const express = require('express');
const router = express.Router();
const { getSheet, syncAndReorderRolls } = require('../config/sheets');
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
    const studentSheet = await getSheet('students');
    const admSheet = await getSheet('admissions');
    const batchSheet = await getSheet('batches');

    const [sRows, aRows, bRows] = await Promise.all([
      studentSheet.getRows(),
      admSheet.getRows(),
      batchSheet.getRows()
    ]);

    const activeAdmissionSet = new Set(
      aRows
        .filter(r => (r.get('status') || '').trim().toLowerCase() === 'active')
        .map(r => String(r.get('admission_no') || '').trim())
    );

    const batchMap = {};
    const batches = bRows.map(r => {
      batchMap[r.get('id')] = r.get('name');
      return { id: r.get('id'), name: r.get('name') };
    }).sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    const students = sRows
      .filter(r => {
        const admNo = String(r.get('admission_no') || '').trim();
        const isStuActive = (r.get('status') || '').trim().toLowerCase() === 'active';
        const isAdmActive = activeAdmissionSet.has(admNo);
        const hasName = (r.get('full_name') || '').trim() !== '';

        return isStuActive && isAdmActive && hasName;
      })
      .map(r => {
        const rawBatchIds = String(r.get('batch_id') || '').split(',').map(id => id.trim()).filter(Boolean);
        const batchNamesList = rawBatchIds.map(id => batchMap[id]).filter(Boolean);
        const mainBatchName = batchNamesList[0] || 'N/A';
        const admNo = String(r.get('admission_no') || '').trim();

        return {
          admission_no: admNo,
          roll_no: r.get('roll_no') || '',
          full_name: r.get('full_name'),
          dob: r.get('dob') || r.get('age') || '',
          phone: r.get('phone') || '',
          batch_id: r.get('batch_id') || '',
          main_batch_name: mainBatchName,
          batch_name: batchNamesList.join(', ') || 'N/A',
          status: r.get('status')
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

// Bulk Assign Batch by Roll Numbers (Updates BOTH students & admissions sheets identically)
// Bulk Add or Remove a Specific Batch by Roll Numbers (Preserves all other existing batches)
router.post('/api/students/bulk-assign-batch', requireAuth, checkStudent, async (req, res) => {
  try {
    const { batch_id, roll_expression, from_roll, to_roll, action_type } = req.body;
    const targetBatch = String(batch_id || '').trim();
    const mode = action_type === 'remove' ? 'remove' : 'add'; // 'add' or 'remove'
    const sessionUser = req.session?.user || {};

    if (!targetBatch) {
      return res.status(400).json({ success: false, error: 'Please select a valid batch!' });
    }

    if (sessionUser.allowed_batch && sessionUser.allowed_batch !== 'all') {
      if (targetBatch !== String(sessionUser.allowed_batch).trim()) {
        return res.status(403).json({ success: false, error: 'Permission Denied: You are not authorized to modify this batch!' });
      }
    }

    const rawExpr = roll_expression !== undefined
      ? roll_expression
      : (from_roll && to_roll ? `${from_roll}-${to_roll}` : '');

    const parsed = parseRollExpressionServer(rawExpr);
    if (parsed.error) return res.status(400).json({ success: false, error: parsed.error });
    const targetRollSet = parsed.rollSet;

    const batchSheet = await getSheet('batches');
    const bRows = await batchSheet.getRows();
    const validBatch = bRows.find(r => String(r.get('id') || '').trim() === targetBatch);
    if (!validBatch) {
      return res.status(400).json({ success: false, error: 'Selected batch does not exist!' });
    }

    const stuSheet = await getSheet('students');
    const admSheet = await getSheet('admissions');
    const [sRows, aRows] = await Promise.all([stuSheet.getRows(), admSheet.getRows()]);

    const admRowMap = {};
    aRows.forEach(r => {
      const adm = String(r.get('admission_no') || '').trim();
      if (adm) admRowMap[adm] = r;
    });

    let updatedCount = 0;
    let stuModified = false;
    let admModified = false;

    for (const sRow of sRows) {
      const st = String(sRow.get('status') || '').trim().toLowerCase();
      if (st !== 'active') continue;

      const rollVal = parseInt(String(sRow.get('roll_no') || '').trim(), 10);
      if (!isNaN(rollVal) && targetRollSet.has(rollVal)) {
        const admNo = String(sRow.get('admission_no') || '').trim();

        // നിലവിലുള്ള എല്ലാ ബാച്ചുകളും അതേപടി എടുക്കുന്നു
        let existingBatches = String(sRow.get('batch_id') || '')
          .split(',')
          .map(b => b.trim())
          .filter(Boolean);

        let isRowChanged = false;

        if (mode === 'remove') {
          // തിരഞ്ഞെടുത്ത ബാച്ച് മാത്രം നീക്കം ചെയ്യുന്നു, മറ്റുള്ളവ നിലനിൽക്കും
          if (existingBatches.includes(targetBatch)) {
            existingBatches = existingBatches.filter(b => b !== targetBatch);
            isRowChanged = true;
          }
        } else {
          // പുതിയ ബാച്ച് ഇല്ലെങ്കിൽ മാത്രം കൂടെ ചേർക്കുന്നു
          if (!existingBatches.includes(targetBatch)) {
            existingBatches.push(targetBatch);
            isRowChanged = true;
          }
        }

        if (isRowChanged) {
          const updatedBatchStr = existingBatches.join(', ');
          sRow.set('batch_id', updatedBatchStr);
          stuModified = true;
          updatedCount++;

          const matchedAdm = admRowMap[admNo];
          if (matchedAdm) {
            matchedAdm.set('batch_id', updatedBatchStr);
            matchedAdm.set('roll_no', String(rollVal));
            admModified = true;
          }
        }
      }
    }

    // ഒറ്റയടിക്ക് എല്ലാ മാറ്റങ്ങളും സേവ് ചെയ്യുന്നു (Quota Error വരില്ല)
    const saveTasks = [];
    if (stuModified) saveTasks.push(stuSheet.saveUpdatedCells());
    if (admModified) saveTasks.push(admSheet.saveUpdatedCells());
    if (saveTasks.length > 0) await Promise.all(saveTasks);

    const actionWord = mode === 'remove' ? 'removed from' : 'added to';
    res.json({
      success: true,
      message: `Batch "${validBatch.get('name')}" ${actionWord} ${updatedCount} student(s). Other batches remain unchanged!`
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

    const stuSheet = await getSheet('students');
    const admSheet = await getSheet('admissions');
    await stuSheet.loadHeaderRow();
    if (!stuSheet.headerValues.includes('password')) {
      return res.status(400).json({ success: false, error: 'Column "password" is missing in the "students" sheet!' });
    }

    const [sRows, aRows] = await Promise.all([stuSheet.getRows(), admSheet.getRows()]);
    const stuRow = sRows.find(r => String(r.get('admission_no')).trim() === targetAdmNo);
    if (!stuRow) return res.status(404).json({ success: false, error: 'Student not found!' });

    const hashedPassword = await hashPassword(password);
    stuRow.set('password', hashedPassword);
    await stuRow.save();

    const admRow = aRows.find(r => String(r.get('admission_no')).trim() === targetAdmNo);
    if (admRow) {
      admRow.set('password', hashedPassword);
      await admRow.save();
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update Roll & Batch from Active Student List (Syncs to BOTH students & admissions sheets)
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

    if (!cleanBatchId) {
      return res.status(400).json({ success: false, error: 'At least one batch is required!' });
    }

    const stuSheet = await getSheet('students');
    const admSheet = await getSheet('admissions');
    const [sRows, aRows] = await Promise.all([stuSheet.getRows(), admSheet.getRows()]);

    const cleanRoll = roll_no !== undefined ? String(roll_no).trim() : '';

    // 1. Update in students sheet
    const row = sRows.find(r => String(r.get('admission_no')).trim() === targetAdmNo);
    if (row) {
      row.set('roll_no', cleanRoll);
      row.set('batch_id', cleanBatchId);
      await row.save();
    }

    // 2. Sync identical roll_no & batch_id to admissions sheet
    const admRow = aRows.find(r => String(r.get('admission_no')).trim() === targetAdmNo);
    if (admRow) {
      admRow.set('roll_no', cleanRoll);
      admRow.set('batch_id', cleanBatchId);
      await admRow.save();
    }

    // 3. Reorder roll numbers across both sheets if roll_no is provided
    if (cleanRoll) {
      await syncAndReorderRolls(targetAdmNo, cleanRoll, stuSheet, admSheet, sRows, aRows);
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/students/:admNo', requireAuth, checkStudent, async (req, res) => {
  try {
    const targetAdmNo = String(req.params.admNo).trim();
    const stuSheet = await getSheet('students');
    const admSheet = await getSheet('admissions');
    const [sRows, aRows] = await Promise.all([stuSheet.getRows(), admSheet.getRows()]);

    const row = sRows.find(r => String(r.get('admission_no')).trim() === targetAdmNo);
    if (!row) return res.status(404).json({ success: false, error: 'Student not found!' });
    await row.delete();

    const admRow = aRows.find(r => String(r.get('admission_no')).trim() === targetAdmNo);
    if (admRow) {
      admRow.set('status', 'pending');
      await admRow.save();
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;