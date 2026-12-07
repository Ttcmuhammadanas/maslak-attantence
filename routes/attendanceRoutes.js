const express = require('express');
const router = express.Router();
const { pool } = require('../config/db');
const { requireAuth, checkAttendance, checkAttendanceView, checkAdmission } = require('../middleware/auth');

async function getUserMap() {
  const [uRows] = await pool.query('SELECT username, name FROM users');
  const userMap = {};
  uRows.forEach(r => {
    const uname = String(r.username || '').trim().toLowerCase();
    const fullName = String(r.name || '').trim();
    if (uname && fullName) userMap[uname] = fullName;
  });
  return userMap;
}

router.get('/attendance', requireAuth, checkAttendance, async (req, res) => {
  try {
    const [[bRows], [sRows]] = await Promise.all([
      pool.query('SELECT * FROM batches'),
      pool.query('SELECT * FROM subjects')
    ]);

    let batches = bRows.map(r => ({ id: r.id, name: r.name })).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    let subjects = sRows.map(r => ({ id: r.id, name: r.name, batch_id: r.batch_id })).sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    const currentUser = req.session?.user || {};
    if (currentUser.allowed_batch && currentUser.allowed_batch !== 'all') {
      batches = batches.filter(b => String(b.id).trim() === String(currentUser.allowed_batch).trim());
    }
    if (currentUser.allowed_subject && currentUser.allowed_subject !== 'all') {
      subjects = subjects.filter(s => String(s.id).trim() === String(currentUser.allowed_subject).trim());
    }

    res.render('attanten', { batches, subjects, user: currentUser });
  } catch (err) {
    res.status(500).send("Database Error: " + err.message);
  }
});

router.get('/api/attendance-data', requireAuth, checkAttendance, async (req, res) => {
  const { batch_id, subject_id, date } = req.query;
  if (!batch_id || !subject_id || !date) return res.status(400).json({ success: false, error: 'Missing required parameters!' });

  try {
    const [[sRows], [bRows], [attRows], userMap] = await Promise.all([
      pool.query('SELECT * FROM students WHERE LOWER(TRIM(status)) = "active" AND TRIM(full_name) != ""'),
      pool.query('SELECT * FROM batches'),
      pool.query('SELECT * FROM attendance WHERE date = ?', [String(date).trim()]),
      getUserMap()
    ]);

    const batchMap = {};
    bRows.forEach(r => { batchMap[r.id] = r.name; });

    let students = sRows.map(r => {
      const admNo = String(r.admission_no || '').trim();
      const rawBatchIds = String(r.batch_id || '').split(',').map(id => id.trim()).filter(Boolean);
      return {
        admission_no: admNo,
        roll_no: r.roll_no || admNo,
        full_name: r.full_name,
        batch_id: r.batch_id,
        batch_name: batchMap[rawBatchIds[0]] || 'N/A'
      };
    });

    if (batch_id !== 'all') {
      students = students.filter(s => String(s.batch_id || '').split(',').map(id => id.trim()).includes(String(batch_id).trim()));
    }

    students.sort((a, b) => {
      const admA = parseInt(String(a.roll_no || a.admission_no).replace(/\D/g, '')) || 0;
      const admB = parseInt(String(b.roll_no || b.admission_no).replace(/\D/g, '')) || 0;
      return admA - admB;
    });

    const statusMap = {};
    let savedBy = '';

    attRows.forEach(r => {
      const matchBatch = batch_id === 'all' || String(r.batch_id || '').trim() === String(batch_id).trim();
      const matchSub = subject_id === 'all' || String(r.subject_id || '').trim() === String(subject_id).trim();

      if (matchBatch && matchSub) {
        const admKey = String(r.admission_no || r.student_id || '').trim();
        statusMap[admKey] = r.status;
        if (r.user) {
          const rawUser = String(r.user).trim();
          savedBy = userMap[rawUser.toLowerCase()] || rawUser;
        }
      }
    });

    res.json({ success: true, students, statusMap, savedBy });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/save-attendance', requireAuth, checkAttendance, async (req, res) => {
  const { subject_id, date, records, user_name } = req.body;
  const sessionUser = req.session?.user || {};
  const loggedInUser = sessionUser.username || user_name || 'Admin';

  if (!subject_id || !date || !records || records.length === 0) {
    return res.status(400).json({ success: false, error: 'Incomplete attendance data!' });
  }

  if (sessionUser.allowed_subject && sessionUser.allowed_subject !== 'all') {
    if (String(subject_id).trim() !== String(sessionUser.allowed_subject).trim()) {
      return res.status(403).json({ success: false, error: 'Permission Denied: You are not authorized for this subject!' });
    }
  }

  if (sessionUser.allowed_batch && sessionUser.allowed_batch !== 'all') {
    const unauthorizedBatch = records.some(r => String(r.batch_id).trim() !== String(sessionUser.allowed_batch).trim());
    if (unauthorizedBatch) {
      return res.status(403).json({ success: false, error: 'Permission Denied: You are not authorized for this batch!' });
    }
  }

  try {
    const cleanDate = String(date).trim();
    const cleanSubId = String(subject_id).trim();

    // ടേബിളിൽ student_id ആണോ admission_no ആണോ കോളം പേര് എന്ന് പരിശോധിക്കുന്നു
    const [cols] = await pool.query('SHOW COLUMNS FROM attendance');
    const colNames = cols.map(c => c.Field);
    const studentCol = colNames.includes('admission_no') ? 'admission_no' : 'student_id';

    const [existingRows] = await pool.query(
      'SELECT * FROM attendance WHERE date = ? AND subject_id = ?',
      [cleanDate, cleanSubId]
    );

    const rowMap = new Map();
    existingRows.forEach(row => {
      const admNo = String(row.admission_no || row.student_id || '').trim();
      const bId = String(row.batch_id || '').trim();
      if (admNo) rowMap.set(`${admNo}_${bId}`, row);
    });

    const alreadyMarked = records.some(r => {
      const admVal = String(r.admission_no || r.student_id || '').trim();
      const bVal = String(r.batch_id || '').trim();
      return rowMap.has(`${admVal}_${bVal}`);
    });

    if (alreadyMarked && sessionUser.can_update != 1) {
      return res.status(403).json({
        success: false,
        error: 'Attendance for this session has already been recorded. You do not have update permission.'
      });
    }

    let newCount = 0;
    let updCount = 0;
    const timestamp = Date.now();
    const toInsert = [];

    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const cleanStudentAdm = String(r.admission_no || r.student_id || '').trim();
      const cleanBatchId = String(r.batch_id || '').trim();
      const matched = rowMap.get(`${cleanStudentAdm}_${cleanBatchId}`);

      if (matched) {
        if (String(matched.status).trim() !== r.status || String(matched.batch_id).trim() !== cleanBatchId) {
          await pool.query(
            'UPDATE attendance SET status = ?, batch_id = ?, user = ? WHERE id = ?',
            [r.status, cleanBatchId, loggedInUser, matched.id]
          );
          updCount++;
        }
      } else {
        toInsert.push([`${timestamp}_${i}`, cleanStudentAdm, cleanBatchId, cleanSubId, cleanDate, r.status, loggedInUser]);
        newCount++;
      }
    }

    if (toInsert.length > 0) {
      await pool.query(
        `INSERT INTO attendance (id, ${studentCol}, batch_id, subject_id, date, status, user) VALUES ?`,
        [toInsert]
      );
    }

    return res.json({
      success: true,
      message: `Attendance saved successfully! (New: ${newCount}, Updated: ${updCount})`
    });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to save attendance: ' + err.message });
  }
});

router.get('/monthly-report', requireAuth, checkAttendanceView, async (req, res) => {
  try {
    const [[bRows], [sRows], [stRows], [admRows], [attRows]] = await Promise.all([
      pool.query('SELECT * FROM batches'),
      pool.query('SELECT * FROM subjects'),
      pool.query('SELECT admission_no, batch_id FROM students'),
      pool.query('SELECT admission_no, batch_id FROM admissions'),
      pool.query('SELECT DISTINCT * FROM attendance')
    ]);

    const batches = bRows
      .map(r => ({ id: String(r.id || '').trim(), name: String(r.name || '').trim() }))
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    const subjects = sRows
      .map(r => ({ id: String(r.id || '').trim(), name: String(r.name || '').trim(), batch_id: String(r.batch_id || '').trim() }))
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    const studentBatchesByAdm = {};
    const collectBatches = (rows) => {
      rows.forEach(r => {
        const adm = String(r.admission_no || r.student_id || '').trim().toLowerCase();
        if (!adm) return;
        const bIds = String(r.batch_id || '').split(',').map(x => x.trim()).filter(Boolean);
        if (!studentBatchesByAdm[adm]) studentBatchesByAdm[adm] = new Set();
        bIds.forEach(id => studentBatchesByAdm[adm].add(id));
      });
    };
    collectBatches(stRows);
    collectBatches(admRows);

    const relatedBatchesMap = {};
    batches.forEach(b => { relatedBatchesMap[b.id] = new Set([b.id]); });

    Object.values(studentBatchesByAdm).forEach(bSet => {
      const arr = Array.from(bSet);
      arr.forEach(primaryId => {
        if (!relatedBatchesMap[primaryId]) relatedBatchesMap[primaryId] = new Set([primaryId]);
        arr.forEach(otherId => relatedBatchesMap[primaryId].add(otherId));
      });
    });

    const relatedSubjectsMap = {};
    batches.forEach(b => { relatedSubjectsMap[b.id] = new Set(); });

    attRows.forEach(r => {
      const adm = String(r.admission_no || r.student_id || '').trim().toLowerCase();
      const subId = String(r.subject_id || '').trim();
      if (!adm || !subId) return;

      const stuBatches = studentBatchesByAdm[adm];
      if (stuBatches) {
        stuBatches.forEach(bId => {
          if (!relatedSubjectsMap[bId]) relatedSubjectsMap[bId] = new Set();
          relatedSubjectsMap[bId].add(subId);
        });
      }
    });

    const relatedBatchesObj = {};
    Object.keys(relatedBatchesMap).forEach(k => { relatedBatchesObj[k] = Array.from(relatedBatchesMap[k]); });

    const relatedSubjectsObj = {};
    Object.keys(relatedSubjectsMap).forEach(k => { relatedSubjectsObj[k] = Array.from(relatedSubjectsMap[k]); });

    res.render('attveiw', { batches, subjects, relatedBatchesMap: relatedBatchesObj, relatedSubjectsMap: relatedSubjectsObj });
  } catch (err) {
    res.status(500).send("Database Error: " + err.message);
  }
});

router.get('/api/monthly-matrix', requireAuth, checkAttendanceView, async (req, res) => {
  const { batch_id, subject_id, month, year } = req.query;
  if (!batch_id || !month || !year) return res.status(400).json({ success: false, error: 'Missing filter parameters!' });

  try {
    const daysInMonth = new Date(year, month, 0).getDate();
    const monthPrefix = `${year}-${String(month).padStart(2, '0')}-%`;

    const [[sRows], [bRows], [attRows], userMap] = await Promise.all([
      pool.query('SELECT * FROM students WHERE LOWER(TRIM(status)) = "active" AND TRIM(full_name) != ""'),
      pool.query('SELECT * FROM batches'),
      pool.query('SELECT * FROM attendance WHERE date LIKE ?', [monthPrefix]),
      getUserMap()
    ]);

    const batchMap = {};
    bRows.forEach(r => { batchMap[r.id] = r.name; });

    let students = sRows.map(r => {
      const admNo = String(r.admission_no || '').trim();
      const rawBatchIds = String(r.batch_id || '').split(',').map(id => id.trim()).filter(Boolean);
      return {
        admission_no: admNo,
        roll_no: r.roll_no || admNo,
        full_name: r.full_name,
        batch_id: r.batch_id,
        batch_name: batchMap[rawBatchIds[0]] || 'N/A'
      };
    });

    if (batch_id !== 'all') {
      students = students.filter(s => String(s.batch_id || '').split(',').map(id => id.trim()).includes(String(batch_id).trim()));
    }

    students.sort((a, b) => {
      const admA = parseInt(String(a.roll_no || a.admission_no).replace(/\D/g, '')) || 0;
      const admB = parseInt(String(b.roll_no || b.admission_no).replace(/\D/g, '')) || 0;
      return admA - admB;
    });

    const attMap = {};
    const teachersSet = new Set();

    attRows.forEach(r => {
      const rDateStr = String(r.date || '').trim();
      if (!rDateStr) return;

      const [, , rDayStr] = rDateStr.split('-');
      const rDay = parseInt(rDayStr, 10);
      const matchBatch = batch_id === 'all' || String(r.batch_id).trim() === String(batch_id).trim();
      const matchSub = !subject_id || subject_id === 'all' || String(r.subject_id).trim() === String(subject_id).trim();

      if (matchBatch && matchSub) {
        const studentAdm = String(r.admission_no || r.student_id || '').trim();
        const st = String(r.status || '').trim().toLowerCase();
        const markedByRaw = String(r.user || '').trim();

        if (markedByRaw) {
          teachersSet.add(userMap[markedByRaw.toLowerCase()] || markedByRaw);
        }

        if (!attMap[studentAdm]) attMap[studentAdm] = {};
        if (!attMap[studentAdm][rDay] || st === 'present') attMap[studentAdm][rDay] = st;
      }
    });

    res.json({ success: true, students, attMap, daysInMonth, markedTeachers: Array.from(teachersSet).join(', ') || '-' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/student-day-details', requireAuth, checkAttendanceView, async (req, res) => {
  const { admission_no, date } = req.query;
  if (!admission_no || !date) return res.status(400).json({ success: false, error: 'Admission Number and Date are required!' });

  try {
    const targetAdmNo = String(admission_no).trim();

    const [cols] = await pool.query('SHOW COLUMNS FROM attendance');
    const colNames = cols.map(c => c.Field);
    const studentCol = colNames.includes('admission_no') ? 'admission_no' : 'student_id';

    const [[sRows], [bRows], [subRows], [attRows], userMap] = await Promise.all([
      pool.query('SELECT * FROM students WHERE admission_no = ?', [targetAdmNo]),
      pool.query('SELECT * FROM batches'),
      pool.query('SELECT * FROM subjects'),
      pool.query(`SELECT * FROM attendance WHERE ${studentCol} = ? AND date = ?`, [targetAdmNo, String(date).trim()]),
      getUserMap()
    ]);

    if (sRows.length === 0) return res.status(404).json({ success: false, error: 'Student not found!' });
    const studentRow = sRows[0];

    const batchMap = {};
    bRows.forEach(r => { batchMap[r.id] = r.name; });

    const subjectMap = {};
    subRows.forEach(r => { subjectMap[r.id] = r.name; });

    const rawBatchIds = String(studentRow.batch_id || '').split(',').map(id => id.trim()).filter(Boolean);
    const batchNames = rawBatchIds.map(id => batchMap[id]).filter(Boolean).join(', ');

    const student = {
      admission_no: targetAdmNo,
      full_name: studentRow.full_name,
      batch_name: batchNames || 'N/A'
    };

    const sessions = attRows.map(r => {
      const rawUser = String(r.user || '').trim();
      return {
        subject_name: subjectMap[r.subject_id] || 'General',
        user: rawUser ? (userMap[rawUser.toLowerCase()] || rawUser) : '-',
        status: r.status,
        created_at: r.date
      };
    });

    res.json({ success: true, student, sessions });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;