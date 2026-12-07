const express = require('express');
const router = express.Router();
const { pool } = require('../config/db');
const { requireAuth, checkManage, isProtectedAdmin, hashPassword, verifyPassword } = require('../middleware/auth');

const DEFAULT_PORTAL_CFG = {
  globalShowForm: true,
  globalShowIdCard: true,
  globalAllowEdit: false,
  globalAllowPasswordChange: false,
  allowedFields: ['phone', 'guardian_phone', 'address', 'place', 'pin', 'district', 'state'],
  studentOverrides: {}
};

async function verifyMainAdminPassword(adminPassword) {
  if (!adminPassword) return { ok: false, status: 400, error: 'Main Admin password is required!' };
  const [uRows] = await pool.query('SELECT * FROM users');
  const protectedAdmins = uRows.filter(r => isProtectedAdmin(r));

  if (protectedAdmins.length === 0) {
    return { ok: false, status: 404, error: 'Main Admin account not found!' };
  }

  for (const adm of protectedAdmins) {
    if (await verifyPassword(adminPassword, adm.password)) {
      return { ok: true };
    }
  }
  return { ok: false, status: 401, error: 'Incorrect Main Admin password!' };
}

router.get('/settings', requireAuth, checkManage, async (req, res) => {
  try {
    const [[bRows], [sRows], [uRows], [aRows], [cRows], [attRows]] = await Promise.all([
      pool.query('SELECT * FROM batches'),
      pool.query('SELECT * FROM subjects'),
      pool.query('SELECT * FROM users'),
      pool.query('SELECT admission_no, roll_no, full_name, batch_id FROM admissions WHERE TRIM(full_name) != ""'),
      pool.query('SELECT config_json FROM app_configs WHERE config_key = "portal_config"'),
      pool.query('SELECT DISTINCT date, batch_id, subject_id FROM attendance WHERE date != "" AND subject_id != ""')
    ]);

    const batchMap = {};
    bRows.forEach(r => { batchMap[String(r.id).trim()] = r.name; });

    const subTotalSessions = {};
    const batchTotalSessions = {};
    const subDailySessions = {};

    attRows.forEach(r => {
      const d = String(r.date || '').trim();
      const b = String(r.batch_id || '').trim();
      const s = String(r.subject_id || '').trim();
      subTotalSessions[s] = (subTotalSessions[s] || 0) + 1;
      if (b) batchTotalSessions[b] = (batchTotalSessions[b] || 0) + 1;
      if (!subDailySessions[s]) subDailySessions[s] = {};
      subDailySessions[s][d] = (subDailySessions[s][d] || 0) + 1;
    });

    const subjects = sRows.map(r => {
      const id = String(r.id).trim();
      const bId = String(r.batch_id || '').trim();
      const dailyMap = subDailySessions[id] || {};
      const dailyList = Object.keys(dailyMap)
        .sort((a, b) => b.localeCompare(a))
        .map(date => ({ date, count: dailyMap[date] }));

      return {
        id,
        name: r.name || '',
        batch_id: bId,
        batch_name: bId === 'all' ? 'All Batches' : (batchMap[bId] || 'Unassigned'),
        total_sessions: subTotalSessions[id] || 0,
        daily_sessions: dailyList
      };
    }).reverse();

    const batches = bRows.map(r => {
      const id = String(r.id).trim();
      const subCount = subjects.filter(s => s.batch_id === id).length;
      return {
        id,
        name: r.name || '',
        subject_count: subCount,
        total_sessions: batchTotalSessions[id] || 0
      };
    }).reverse();

    const users = uRows
      .filter(r => !isProtectedAdmin(r))
      .map(r => {
        const bId = String(r.allowed_batch || 'all').trim();
        const sId = String(r.allowed_subject || 'all').trim();
        const matchedSub = subjects.find(s => s.id === sId);

        return {
          id: String(r.id).trim(),
          name: r.name || '',
          phone: r.phone || '',
          username: r.username || '',
          role: String(r.role || 'sub_admin').trim(),
          allowed_batch: bId,
          allowed_batch_name: bId === 'all' ? 'All Batches' : (batchMap[bId] || bId),
          allowed_subject: sId,
          allowed_subject_name: sId === 'all' ? 'All Subjects' : (matchedSub ? matchedSub.name : sId),
          can_attendance: r.can_attendance == 1,
          can_update: r.can_update == 1,
          can_manage: r.can_manage == 1,
          can_attendanceveiw: r.can_attendanceveiw == 1,
          can_studet: r.can_studet == 1,
          can_admission: r.can_admission == 1,
          can_studio: r.can_studio == 1,
          can_biometric: r.can_biometric == 1,
          has_biometric: Boolean(r.biometric_credential || r.webauthn_id || r.credential_id)
        };
      })
      .reverse();

    const students = aRows.map(r => {
      const rawB = String(r.batch_id || '').split(',').map(x => x.trim()).filter(Boolean);
      return {
        admission_no: String(r.admission_no || '').trim(),
        roll_no: r.roll_no || '',
        full_name: r.full_name || '',
        batch_name: rawB.map(id => batchMap[id]).filter(Boolean).join(', ') || 'No Batch'
      };
    }).reverse();

    let portalCfg = { ...DEFAULT_PORTAL_CFG };
    if (cRows.length > 0 && cRows[0].config_json) {
      try {
        portalCfg = { ...DEFAULT_PORTAL_CFG, ...JSON.parse(cRows[0].config_json) };
      } catch (e) {}
    }

    res.render('add', { batches, subjects, users, students, portalCfg });
  } catch (err) {
    console.error('Settings Page Error:', err);
    res.status(500).send("Database Error: " + err.message);
  }
});

// BATCH ROUTES
router.post('/api/batches', requireAuth, checkManage, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name) return res.status(400).json({ success: false, error: 'Batch name is required!' });
    await pool.query('INSERT INTO batches (id, name) VALUES (?, ?)', [Date.now().toString(), name.trim()]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/batches/:id', requireAuth, checkManage, async (req, res) => {
  try {
    const { name } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ success: false, error: 'Batch name is required!' });
    const [result] = await pool.query('UPDATE batches SET name = ? WHERE id = ?', [name.trim(), String(req.params.id).trim()]);
    if (result.affectedRows === 0) return res.status(404).json({ success: false, error: 'Batch not found!' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/batches/:id', requireAuth, checkManage, async (req, res) => {
  try {
    const authCheck = await verifyMainAdminPassword(req.body.adminPassword);
    if (!authCheck.ok) return res.status(authCheck.status).json({ success: false, error: authCheck.error });
    await pool.query('DELETE FROM batches WHERE id = ?', [String(req.params.id).trim()]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// SUBJECT ROUTES
router.post('/api/subjects', requireAuth, checkManage, async (req, res) => {
  try {
    const { name, batch_id } = req.body;
    if (!name || !batch_id) return res.status(400).json({ success: false, error: 'Subject name and batch are required!' });
    await pool.query('INSERT INTO subjects (id, name, batch_id) VALUES (?, ?, ?)', [Date.now().toString(), name.trim(), String(batch_id).trim()]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/subjects/:id', requireAuth, checkManage, async (req, res) => {
  try {
    const { name, batch_id } = req.body;
    if (!name || !name.trim() || !batch_id) return res.status(400).json({ success: false, error: 'Subject name and batch are required!' });
    const [result] = await pool.query('UPDATE subjects SET name = ?, batch_id = ? WHERE id = ?', [name.trim(), String(batch_id).trim(), String(req.params.id).trim()]);
    if (result.affectedRows === 0) return res.status(404).json({ success: false, error: 'Subject not found!' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/subjects/:id', requireAuth, checkManage, async (req, res) => {
  try {
    const authCheck = await verifyMainAdminPassword(req.body.adminPassword);
    if (!authCheck.ok) return res.status(authCheck.status).json({ success: false, error: authCheck.error });
    await pool.query('DELETE FROM subjects WHERE id = ?', [String(req.params.id).trim()]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// USER ROUTES
router.post('/api/users', requireAuth, checkManage, async (req, res) => {
  const {
    name, phone, username, password, role, allowed_batch, allowed_subject,
    can_attendance, can_update, can_manage, can_attendanceveiw, can_studet, can_admission, can_studio, can_biometric
  } = req.body;

  if (!username || !password) return res.status(400).json({ success: false, error: 'Username and password are required!' });

  let finalRole = String(role || 'sub_admin').trim().toLowerCase();
  if (finalRole === 'super_admin' || finalRole === 'admin') finalRole = 'sub_admin';

  let finalBatch = 'all';
  let finalSubject = 'all';
  if (finalRole === 'batch_leader' && allowed_batch) finalBatch = String(allowed_batch).trim();
  else if (finalRole === 'subject_leader' && allowed_batch && allowed_subject) {
    finalBatch = String(allowed_batch).trim();
    finalSubject = String(allowed_subject).trim();
  }

  try {
    const [existing] = await pool.query('SELECT id FROM users WHERE LOWER(TRIM(username)) = ?', [username.trim().toLowerCase()]);
    if (existing.length > 0) return res.status(400).json({ success: false, error: 'Username already exists!' });

    const [cols] = await pool.query('SHOW COLUMNS FROM users');
    const hasBioCol = cols.some(c => c.Field === 'can_biometric');

    const hashedPassword = await hashPassword(password);
    if (hasBioCol) {
      await pool.query(
        `INSERT INTO users (id, name, phone, username, password, role, allowed_batch, allowed_subject, can_attendance, can_update, can_manage, can_attendanceveiw, can_studet, can_admission, can_studio, can_biometric)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Date.now().toString(), (name || username).trim(), (phone || '').trim(), username.trim(), hashedPassword,
          finalRole, finalBatch, finalSubject,
          can_attendance ? 1 : 0, can_update ? 1 : 0, can_manage ? 1 : 0,
          can_attendanceveiw ? 1 : 0, can_studet ? 1 : 0, can_admission ? 1 : 0, can_studio ? 1 : 0, can_biometric ? 1 : 0
        ]
      );
    } else {
      await pool.query(
        `INSERT INTO users (id, name, phone, username, password, role, allowed_batch, allowed_subject, can_attendance, can_update, can_manage, can_attendanceveiw, can_studet, can_admission, can_studio)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          Date.now().toString(), (name || username).trim(), (phone || '').trim(), username.trim(), hashedPassword,
          finalRole, finalBatch, finalSubject,
          can_attendance ? 1 : 0, can_update ? 1 : 0, can_manage ? 1 : 0,
          can_attendanceveiw ? 1 : 0, can_studet ? 1 : 0, can_admission ? 1 : 0, can_studio ? 1 : 0
        ]
      );
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/users/:id', requireAuth, checkManage, async (req, res) => {
  const targetId = String(req.params.id).trim();
  const {
    name, phone, username, password, role, allowed_batch, allowed_subject,
    can_attendance, can_update, can_manage, can_attendanceveiw, can_studet, can_admission, can_studio, can_biometric
  } = req.body;

  if (!name || !username) return res.status(400).json({ success: false, error: 'Name and Username are required!' });

  let finalRole = String(role || 'sub_admin').trim().toLowerCase();
  if (finalRole === 'super_admin' || finalRole === 'admin') finalRole = 'sub_admin';

  let finalBatch = 'all';
  let finalSubject = 'all';
  if (finalRole === 'batch_leader' && allowed_batch) finalBatch = String(allowed_batch).trim();
  else if (finalRole === 'subject_leader' && allowed_batch && allowed_subject) {
    finalBatch = String(allowed_batch).trim();
    finalSubject = String(allowed_subject).trim();
  }

  try {
    const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [targetId]);
    if (rows.length === 0) return res.status(404).json({ success: false, error: 'User not found!' });
    if (isProtectedAdmin(rows[0])) return res.status(403).json({ success: false, error: 'Protected Admin account cannot be edited here!' });

    const [dup] = await pool.query('SELECT id FROM users WHERE id != ? AND LOWER(TRIM(username)) = ?', [targetId, username.trim().toLowerCase()]);
    if (dup.length > 0) return res.status(400).json({ success: false, error: 'Username already taken by another user!' });

    const [cols] = await pool.query('SHOW COLUMNS FROM users');
    const hasBioCol = cols.some(c => c.Field === 'can_biometric');

    let passSql = '';
    const bioSql = hasBioCol ? ', can_biometric=?' : '';
    const params = [
      name.trim(), (phone || '').trim(), username.trim(), finalRole, finalBatch, finalSubject,
      can_attendance ? 1 : 0, can_update ? 1 : 0, can_manage ? 1 : 0,
      can_attendanceveiw ? 1 : 0, can_studet ? 1 : 0, can_admission ? 1 : 0, can_studio ? 1 : 0
    ];
    if (hasBioCol) params.push(can_biometric ? 1 : 0);

    if (password && password.trim() !== '') {
      passSql = ', password = ?';
      params.push(await hashPassword(password.trim()));
    }
    params.push(targetId);

    await pool.query(
      `UPDATE users SET name=?, phone=?, username=?, role=?, allowed_batch=?, allowed_subject=?,
       can_attendance=?, can_update=?, can_manage=?, can_attendanceveiw=?, can_studet=?, can_admission=?, can_studio=? ${bioSql} ${passSql}
       WHERE id = ?`,
      params
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/users/:id', requireAuth, checkManage, async (req, res) => {
  try {
    const authCheck = await verifyMainAdminPassword(req.body.adminPassword);
    if (!authCheck.ok) return res.status(authCheck.status).json({ success: false, error: authCheck.error });

    const targetId = String(req.params.id).trim();
    const [rows] = await pool.query('SELECT * FROM users WHERE id = ?', [targetId]);
    if (rows.length === 0) return res.status(404).json({ success: false, error: 'User not found!' });
    if (isProtectedAdmin(rows[0])) return res.status(403).json({ success: false, error: 'Protected Admin account cannot be deleted!' });

    await pool.query('DELETE FROM users WHERE id = ?', [targetId]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// BIOMETRIC CLEAR ROUTE
router.delete('/api/biometrics/:id', requireAuth, checkManage, async (req, res) => {
  try {
    const authCheck = await verifyMainAdminPassword(req.body.adminPassword);
    if (!authCheck.ok) return res.status(authCheck.status).json({ success: false, error: authCheck.error });

    const targetId = String(req.params.id).trim();
    const [cols] = await pool.query('SHOW COLUMNS FROM users');
    const colNames = cols.map(c => c.Field);
    const bioFields = ['biometric_credential', 'webauthn_id', 'credential_id', 'public_key', 'counter'].filter(f => colNames.includes(f));

    if (bioFields.length > 0) {
      const setClause = bioFields.map(f => `${f} = NULL`).join(', ');
      await pool.query(`UPDATE users SET ${setClause} WHERE id = ?`, [targetId]);
    }
    res.json({ success: true, message: 'Biometric data cleared successfully!' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/change-password', requireAuth, async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) return res.status(400).json({ success: false, error: 'Both current and new passwords are required!' });

  try {
    const [rows] = await pool.query('SELECT * FROM users WHERE TRIM(username) = ?', [String(req.session.user.username).trim()]);
    if (rows.length === 0) return res.status(404).json({ success: false, error: 'User record not found!' });

    const isMatch = await verifyPassword(currentPassword, rows[0].password);
    if (!isMatch) return res.status(401).json({ success: false, error: 'Current password is incorrect!' });

    await pool.query('UPDATE users SET password = ? WHERE id = ?', [await hashPassword(newPassword), rows[0].id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/clear/:target', requireAuth, checkManage, async (req, res) => {
  const target = req.params.target;
  const allowedTargets = ['attendance', 'students', 'subjects', 'batches', 'users'];
  if (!allowedTargets.includes(target)) return res.status(400).json({ success: false, error: 'Invalid clear target!' });

  try {
    const authCheck = await verifyMainAdminPassword(req.body.adminPassword);
    if (!authCheck.ok) return res.status(authCheck.status).json({ success: false, error: authCheck.error });

    if (target === 'users') {
      await pool.query('DELETE FROM users WHERE role != "super_admin" AND LOWER(username) != "admin"');
    } else if (target === 'students') {
      await pool.query('DELETE FROM students');
      await pool.query('DELETE FROM admissions');
    } else {
      await pool.query(`DELETE FROM ${target}`);
    }

    res.json({ success: true, message: `All ${target} records have been cleared successfully!` });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Failed to clear records: ' + err.message });
  }
});

module.exports = router;