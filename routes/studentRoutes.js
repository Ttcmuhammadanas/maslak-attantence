const express = require('express');
const router = express.Router();
const { pool, syncAndReorderRolls } = require('../config/db');
const { requireAuth, checkStudent, hashPassword } = require('../middleware/auth');

function parseRollExpressionServer(expr) {
  const clean = String(expr || '').trim();
  if (!clean || clean.length > 300) return { error: 'Invalid or overly long roll number input!' };
  if (!/^[0-9,\-\s]+$/.test(clean)) return { error: 'Invalid characters! Use only numbers, commas (,), and hyphens (-).' };

  const rollSet = new Set();
  const parts = clean.split(',').map(p => p.trim()).filter(Boolean);
  if (parts.length === 0) return { error: 'Please provide at least one roll number!' };

  for (const part of parts) {
    if (part.includes('-')) {
      const bounds = part.split('-').map(b => b.trim());
      if (bounds.length !== 2 || !bounds[0] || !bounds[1]) return { error: `Invalid range syntax "${part}".` };
      const start = parseInt(bounds[0], 10);
      const end = parseInt(bounds[1], 10);
      if (isNaN(start) || isNaN(end) || start < 1 || end < start || end > 100000) return { error: `Invalid roll range "${part}".` };
      if (end - start > 500) return { error: 'Range cannot exceed 500 roll numbers per request!' };
      for (let n = start; n <= end; n++) rollSet.add(n);
    } else {
      const num = parseInt(part, 10);
      if (isNaN(num) || num < 1 || num > 100000) return { error: `Invalid roll number "${part}".` };
      rollSet.add(num);
    }
  }

  if (rollSet.size === 0 || rollSet.size > 500) return { error: 'Please specify between 1 and 500 valid roll numbers!' };
  return { rollSet };
}

router.get('/students', requireAuth, checkStudent, async (req, res) => {
  try {
    const [[sRows], [aRows], [bRows]] = await Promise.all([
      pool.query('SELECT * FROM students WHERE LOWER(TRIM(status)) = "active" AND TRIM(full_name) != ""'),
      pool.query('SELECT admission_no FROM admissions WHERE LOWER(TRIM(status)) = "active"'),
      pool.query('SELECT * FROM batches')
    ]);

    const activeAdmissionSet = new Set(aRows.map(r => String(r.admission_no || '').trim()));
    const batchMap = {};
    const batches = bRows.map(r => {
      batchMap[r.id] = r.name;
      return { id: r.id, name: r.name };
    }).sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    const students = sRows
      .filter(r => activeAdmissionSet.has(String(r.admission_no || '').trim()))
      .map(r => {
        const rawBatchIds = String(r.batch_id || '').split(',').map(id => id.trim()).filter(Boolean);
        const batchNamesList = rawBatchIds.map(id => batchMap[id]).filter(Boolean);
        return {
          admission_no: String(r.admission_no || '').trim(),
          roll_no: r.roll_no || '',
          full_name: r.full_name,
          dob: r.dob || '',
          phone: r.phone || '',
          batch_id: r.batch_id || '',
          main_batch_name: batchNamesList[0] || 'N/A',
          batch_name: batchNamesList.join(', ') || 'N/A',
          status: r.status
        };
      })
      .sort((a, b) => {
        const rollA = parseInt(String(a.roll_no || a.admission_no).replace(/\D/g, '')) || 0;
        const rollB = parseInt(String(b.roll_no || b.admission_no).replace(/\D/g, '')) || 0;
        return rollA - rollB;
      });

    res.render('studet', { students, batches });
  } catch (err) {
    res.status(500).send("Database Error: " + err.message);
  }
});

router.post('/api/students/bulk-assign-batch', requireAuth, checkStudent, async (req, res) => {
  try {
    const { batch_id, roll_expression, from_roll, to_roll, action_type } = req.body;
    const targetBatch = String(batch_id || '').trim();
    const mode = action_type === 'remove' ? 'remove' : 'add';
    const sessionUser = req.session?.user || {};

    if (!targetBatch) return res.status(400).json({ success: false, error: 'Please select a valid batch!' });

    if (sessionUser.allowed_batch && sessionUser.allowed_batch !== 'all') {
      if (targetBatch !== String(sessionUser.allowed_batch).trim()) {
        return res.status(403).json({ success: false, error: 'Permission Denied: You are not authorized to modify this batch!' });
      }
    }

    const rawExpr = roll_expression !== undefined ? roll_expression : (from_roll && to_roll ? `${from_roll}-${to_roll}` : '');
    const parsed = parseRollExpressionServer(rawExpr);
    if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
    const targetRollSet = parsed.rollSet;

    const [bRows] = await pool.query('SELECT * FROM batches WHERE id = ?', [targetBatch]);
    if (bRows.length === 0) return res.status(400).json({ success: false, error: 'Selected batch does not exist!' });

    const [sRows] = await pool.query('SELECT admission_no, roll_no, batch_id FROM students WHERE LOWER(TRIM(status)) = "active"');
    let updatedCount = 0;

    for (const stu of sRows) {
      const rollVal = parseInt(String(stu.roll_no || '').trim(), 10);
      if (!isNaN(rollVal) && targetRollSet.has(rollVal)) {
        const admNo = String(stu.admission_no || '').trim();
        let existingBatches = String(stu.batch_id || '').split(',').map(b => b.trim()).filter(Boolean);
        let isChanged = false;

        if (mode === 'remove') {
          if (existingBatches.includes(targetBatch)) {
            existingBatches = existingBatches.filter(b => b !== targetBatch);
            isChanged = true;
          }
        } else {
          if (!existingBatches.includes(targetBatch)) {
            existingBatches.push(targetBatch);
            isChanged = true;
          }
        }

        if (isChanged) {
          const updatedBatchStr = existingBatches.join(', ');
          await pool.query('UPDATE students SET batch_id = ? WHERE admission_no = ?', [updatedBatchStr, admNo]);
          await pool.query('UPDATE admissions SET batch_id = ?, roll_no = ? WHERE admission_no = ?', [updatedBatchStr, String(rollVal), admNo]);
          updatedCount++;
        }
      }
    }

    const actionWord = mode === 'remove' ? 'removed from' : 'added to';
    res.json({
      success: true,
      message: `Batch "${bRows[0].name}" ${actionWord} ${updatedCount} student(s). Other batches remain unchanged!`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to update batch: ' + err.message });
  }
});

router.put('/api/students/:admNo/password', requireAuth, checkStudent, async (req, res) => {
  try {
    const targetAdmNo = String(req.params.admNo).trim();
    const { password } = req.body;
    if (!password) return res.status(400).json({ success: false, error: 'Password is required!' });

    const hashedPassword = await hashPassword(password);
    const [result] = await pool.query('UPDATE students SET password = ? WHERE admission_no = ?', [hashedPassword, targetAdmNo]);
    if (result.affectedRows === 0) return res.status(404).json({ success: false, error: 'Student not found!' });

    await pool.query('UPDATE admissions SET password = ? WHERE admission_no = ?', [hashedPassword, targetAdmNo]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/students/:admNo', requireAuth, checkStudent, async (req, res) => {
  try {
    const targetAdmNo = String(req.params.admNo).trim();
    const { batch_id, roll_no } = req.body;

    let cleanBatchId = '';
    if (Array.isArray(batch_id)) {
      cleanBatchId = batch_id.map(id => String(id).trim()).filter(Boolean).join(', ');
    } else if (batch_id !== undefined && batch_id !== null) {
      cleanBatchId = String(batch_id).split(',').map(id => id.trim()).filter(Boolean).join(', ');
    }

    if (!cleanBatchId) return res.status(400).json({ success: false, error: 'At least one batch is required!' });

    const cleanRoll = roll_no !== undefined ? String(roll_no).trim() : '';

    await pool.query('UPDATE students SET roll_no = ?, batch_id = ? WHERE admission_no = ?', [cleanRoll, cleanBatchId, targetAdmNo]);
    await pool.query('UPDATE admissions SET roll_no = ?, batch_id = ? WHERE admission_no = ?', [cleanRoll, cleanBatchId, targetAdmNo]);

    if (cleanRoll) {
      await syncAndReorderRolls(targetAdmNo, cleanRoll);
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/students/:admNo', requireAuth, checkStudent, async (req, res) => {
  try {
    const targetAdmNo = String(req.params.admNo).trim();
    const [result] = await pool.query('DELETE FROM students WHERE admission_no = ?', [targetAdmNo]);
    if (result.affectedRows === 0) return res.status(404).json({ success: false, error: 'Student not found!' });

    await pool.query('UPDATE admissions SET status = "pending" WHERE admission_no = ?', [targetAdmNo]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;