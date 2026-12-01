const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const { pool } = require('../config/db');
const { getBrandingUrls, getIdBrandingUrls } = require('../config/upload');
const { requireAuth, hashPassword, verifyPassword } = require('../middleware/auth');

const photoStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, '../public/uploads')),
  filename: (req, file, cb) => cb(null, Date.now() + '-' + file.originalname.replace(/\s+/g, '_'))
});

const studentPhotoUpload = multer({
  storage: photoStorage,
  limits: { fileSize: 1 * 1024 * 1024 } // Max 1 MB limit
});

// Helper: Convert uploaded file to Base64 Data URL for permanent TiDB storage
function fileToBase64(fileObj) {
  if (!fileObj || !fileObj.path) return '';
  if (fileObj.size > 1 * 1024 * 1024) {
    try { fs.unlinkSync(fileObj.path); } catch (e) {}
    throw new Error('Photo size must be under 1 MB!');
  }
  try {
    const b64 = fs.readFileSync(fileObj.path).toString('base64');
    const dataUrl = `data:${fileObj.mimetype};base64,${b64}`;
    try { fs.unlinkSync(fileObj.path); } catch (e) {}
    return dataUrl;
  } catch (e) {
    return '';
  }
}

// Helper: Fetch Header & Footer from TiDB (with local fallback)
async function getDbBranding(key, fallbackFn) {
  const fallback = fallbackFn ? fallbackFn() : { headerUrl: '', footerUrl: '' };
  try {
    const [rows] = await pool.query('SELECT config_json FROM app_configs WHERE config_key = ?', [key]);
    if (rows.length > 0 && rows[0].config_json) {
      const dbData = JSON.parse(rows[0].config_json);
      return {
        headerUrl: dbData.headerUrl || fallback.headerUrl || '',
        footerUrl: dbData.footerUrl || fallback.footerUrl || ''
      };
    }
  } catch (e) {}
  return fallback;
}

const DEFAULT_PORTAL_CFG = {
  globalShowForm: true,
  globalShowIdCard: true,
  globalAllowEdit: false,
  globalAllowPasswordChange: false,
  allowedFields: ['phone', 'guardian_phone', 'address', 'place', 'pin', 'district', 'state'],
  studentOverrides: {}
};

async function getConfigJson(key, fallback = {}) {
  try {
    const [rows] = await pool.query('SELECT config_json FROM app_configs WHERE config_key = ?', [key]);
    if (rows.length > 0 && rows[0].config_json) {
      return { ...fallback, ...JSON.parse(rows[0].config_json) };
    }
  } catch (e) {}
  return { ...fallback };
}

function getEffectiveStudentPerms(cfg, admNo) {
  const ov = (cfg.studentOverrides && cfg.studentOverrides[admNo]) || {};
  return {
    showForm: ov.showForm !== undefined ? ov.showForm : cfg.globalShowForm,
    showIdCard: ov.showIdCard !== undefined ? ov.showIdCard : cfg.globalShowIdCard,
    allowEdit: ov.allowEdit !== undefined ? ov.allowEdit : cfg.globalAllowEdit,
    allowPasswordChange: ov.allowPasswordChange !== undefined ? ov.allowPasswordChange : Boolean(cfg.globalAllowPasswordChange),
    allowedFields: cfg.allowedFields || []
  };
}

// ==========================================
// 1. STUDENT LOGIN ROUTES (/student-login)
// ==========================================
router.get('/student-login', (req, res) => {
  if (req.session && req.session.student) return res.redirect('/my-attendance');
  res.render('student_login', { error: null });
});

router.post('/student-login', async (req, res) => {
  const admNo = String(req.body.admission_no || '').trim();
  const password = String(req.body.password || '').trim();

  if (!admNo || !password) {
    return res.render('student_login', { error: 'Please enter Admission No and Password.' });
  }

  try {
    const [rows] = await pool.query(
      'SELECT * FROM admissions WHERE LOWER(TRIM(admission_no)) = ?',
      [admNo.toLowerCase()]
    );

    if (rows.length === 0) {
      return res.render('student_login', { error: 'Invalid Admission Number!' });
    }

    const stuRow = rows[0];
    const actualAdmNo = String(stuRow.admission_no || '').trim();
    const savedSecret = String(stuRow.password_hash || stuRow.password || '').trim();

    let isMatch = false;
    if (savedSecret !== '') {
      isMatch = await verifyPassword(password, savedSecret);
    } else {
      isMatch = (password.toLowerCase() === actualAdmNo.toLowerCase());
    }

    if (!isMatch) {
      return res.render('student_login', { error: 'Incorrect Password! (If not set, try your Admission Number)' });
    }

    req.session.student = {
      admission_no: actualAdmNo,
      full_name: stuRow.full_name || '',
      batch_id: stuRow.batch_id || ''
    };

    res.redirect('/my-attendance');
  } catch (err) {
    res.render('student_login', { error: 'Login Error: ' + err.message });
  }
});

// ==========================================
// 2. STUDENT ATTENDANCE & PORTAL (/my-attendance)
// ==========================================
router.get('/my-attendance', async (req, res) => {
  if (!req.session || !req.session.student) return res.redirect('/student-login');
  const targetAdmNo = String(req.session.student.admission_no || '').trim();

  const now = new Date();
  const selectedDate = String(req.query.date || '').trim();
  let selectedMonth = parseInt(req.query.month, 10) || (now.getMonth() + 1);
  let selectedYear = parseInt(req.query.year, 10) || now.getFullYear();

  if (selectedDate && selectedDate.includes('-')) {
    const [dY, dM] = selectedDate.split('-');
    if (dY && dM) {
      selectedYear = parseInt(dY, 10);
      selectedMonth = parseInt(dM, 10);
    }
  }

  try {
    const [cols] = await pool.query('SHOW COLUMNS FROM attendance');
    const colNames = cols.map(c => c.Field);
    const studentCol = colNames.includes('admission_no') ? 'admission_no' : 'student_id';

    const [[aRows], [attRows], [bRows], [sRows], [uRows], portalCfg] = await Promise.all([
      pool.query('SELECT * FROM admissions WHERE LOWER(TRIM(admission_no)) = ?', [targetAdmNo.toLowerCase()]),
      pool.query(`SELECT * FROM attendance WHERE LOWER(TRIM(${studentCol})) = ?`, [targetAdmNo.toLowerCase()]),
      pool.query('SELECT * FROM batches'),
      pool.query('SELECT * FROM subjects'),
      pool.query('SELECT id, username, name FROM users'),
      getConfigJson('portal_config', DEFAULT_PORTAL_CFG)
    ]);

    if (aRows.length === 0) {
      delete req.session.student;
      return res.redirect('/student-login');
    }

    const batchMap = {};
    bRows.forEach(r => {
      const id = String(r.id || '').trim();
      if (id) batchMap[id] = String(r.name || '').trim();
    });

    const subjectMap = {};
    sRows.forEach(r => {
      const id = String(r.id || '').trim();
      if (id) subjectMap[id] = String(r.name || '').trim();
    });

    const teacherMap = {};
    uRows.forEach(r => {
      const uname = String(r.username || '').trim().toLowerCase();
      const uid = String(r.id || '').trim().toLowerCase();
      const actualName = String(r.name || '').trim();
      if (uname && actualName) teacherMap[uname] = actualName;
      if (uid && actualName) teacherMap[uid] = actualName;
    });

    const admRow = aRows[0];
    const rawB = String(admRow.batch_id || '').split(',').map(x => x.trim()).filter(Boolean);
    const batchNames = rawB.map(id => batchMap[id]).filter(Boolean);

    const student = {
      admission_no: admRow.admission_no || '',
      roll_no: admRow.roll_no || '',
      full_name: admRow.full_name || '',
      father_name: admRow.father_name || '',
      dob: admRow.dob || '',
      phone: admRow.phone || '',
      place: admRow.place || '-',
      photo_url: admRow.photo_file || '',
      photo_file: admRow.photo_file || '',
      main_batch_name: batchNames[0] || 'No Batch',
      batch_name: batchNames.join(', ') || 'No Batch',
      status: admRow.status || ''
    };

    const records = attRows
      .filter(r => {
        const dStr = String(r.date || '').trim();
        if (!dStr) return false;

        const parts = dStr.split(/[-/\s]/);
        if (parts.length < 3) return false;

        let d = 0, m = 0, y = 0;
        if (parts[0].length === 4) {
          y = parseInt(parts[0], 10);
          m = parseInt(parts[1], 10);
          d = parseInt(parts[2], 10);
        } else {
          d = parseInt(parts[0], 10);
          m = parseInt(parts[1], 10);
          y = parseInt(parts[2], 10);
        }

        if (selectedDate) {
          const normRowDate = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
          return normRowDate === selectedDate;
        }

        return m === selectedMonth && y === selectedYear;
      })
      .map(r => {
        const rawSt = String(r.status || '').trim().toLowerCase();
        let normStatus = rawSt;
        if (rawSt === 'p' || rawSt === 'present') normStatus = 'present';
        else if (rawSt === 'a' || rawSt === 'absent') normStatus = 'absent';
        else if (rawSt === 'l' || rawSt === 'lv' || rawSt === 'leave' || rawSt === 'late') normStatus = 'leave';

        const subId = String(r.subject_id || '').trim();
        const savedUsername = String(r.user || '').trim().toLowerCase();

        return {
          date: r.date || '',
          subject: subjectMap[subId] || '-',
          teacher: teacherMap[savedUsername] || (r.user || '-'),
          status: normStatus
        };
      })
      .reverse();

    const stats = { present: 0, absent: 0, leave: 0, total: records.length, percentage: 0 };
    records.forEach(rec => {
      if (rec.status === 'present') stats.present++;
      else if (rec.status === 'absent') stats.absent++;
      else if (rec.status === 'leave') stats.leave++;
    });
    if (stats.total > 0) {
      stats.percentage = Math.round((stats.present / stats.total) * 100);
    }

    const perms = getEffectiveStudentPerms(portalCfg, targetAdmNo);
    res.render('student_attendance', { student, records, stats, perms, selectedMonth, selectedYear, selectedDate });
  } catch (err) {
    res.status(500).send('Portal Error: ' + err.message);
  }
});

// ==========================================
// 3. ADMIN STUDENT PORTAL CONTROL API
// ==========================================
router.get('/student-portal-control', requireAuth, (req, res) => {
  res.redirect('/settings');
});

router.post('/api/student-portal-control', requireAuth, async (req, res) => {
  try {
    const jsonStr = JSON.stringify(req.body);
    const [existing] = await pool.query('SELECT config_key FROM app_configs WHERE config_key = "portal_config"');

    if (existing.length > 0) {
      await pool.query('UPDATE app_configs SET config_json = ? WHERE config_key = "portal_config"', [jsonStr]);
    } else {
      await pool.query('INSERT INTO app_configs (config_key, config_json) VALUES ("portal_config", ?)', [jsonStr]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// 4. STUDENT ADMISSION FORM & SELF-UPDATE
// ==========================================
router.get('/my-admission-form', async (req, res) => {
  if (!req.session || !req.session.student) return res.redirect('/student-login');
  const targetAdmNo = String(req.session.student.admission_no || '').trim();

  try {
    const [[aRows], [bRows], portalCfg, formTpl, branding] = await Promise.all([
      pool.query('SELECT * FROM admissions WHERE LOWER(TRIM(admission_no)) = ?', [targetAdmNo.toLowerCase()]),
      pool.query('SELECT * FROM batches'),
      getConfigJson('portal_config', DEFAULT_PORTAL_CFG),
      getConfigJson('form_config', {}),
      getDbBranding('form_branding', getBrandingUrls)
    ]);

    const perms = getEffectiveStudentPerms(portalCfg, targetAdmNo);
    if (!perms.showForm) {
      return res.status(403).send('<h3 style="font-family:sans-serif;text-align:center;margin-top:40px;">Admission Form view is currently disabled by Administrator.</h3>');
    }

    if (aRows.length === 0) return res.status(404).send('Admission record not found!');
    const admRow = aRows[0];

    const batchMap = {};
    bRows.forEach(r => { batchMap[r.id] = r.name; });

    const rawBatchIds = String(admRow.batch_id || '').split(',').map(id => id.trim()).filter(Boolean);
    const batchNames = rawBatchIds.map(id => batchMap[id]).filter(Boolean).join(', ') || 'N/A';

    const student = {
      admission_no: admRow.admission_no || '',
      roll_no: admRow.roll_no || '',
      full_name: admRow.full_name || '',
      dob: admRow.dob || '',
      father_name: admRow.father_name || '',
      phone: admRow.phone || '',
      guardian_phone: admRow.guardian_phone || '',
      aadhaar_no: admRow.aadhaar_no || '',
      photo_file: admRow.photo_file || '',
      address: admRow.address || '',
      place: admRow.place || '',
      pin: admRow.pin || '',
      district: admRow.district || '',
      state: admRow.state || '',
      is_muthallim: admRow.is_muthallim || 'no',
      prev_institution: admRow.prev_institution || '',
      prev_place: admRow.prev_place || '',
      school_class: admRow.school_class || '',
      madrasa_class: admRow.madrasa_class || '',
      batch_name: batchNames,
      created_at: admRow.created_at || ''
    };

    res.render('student_application_print', { student, branding, formTpl, perms });
  } catch (err) {
    res.status(500).send('Database Error: ' + err.message);
  }
});

router.post('/api/my-admission-update', (req, res, next) => {
  studentPhotoUpload.single('photo')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ success: false, error: 'Photo size must be under 1 MB!' });
      }
      return res.status(400).json({ success: false, error: err.message });
    }
    next();
  });
}, async (req, res) => {
  if (!req.session || !req.session.student) return res.status(401).json({ success: false, error: 'Unauthorized' });
  const targetAdmNo = String(req.session.student.admission_no || '').trim();

  try {
    const portalCfg = await getConfigJson('portal_config', DEFAULT_PORTAL_CFG);
    const perms = getEffectiveStudentPerms(portalCfg, targetAdmNo);

    if (!perms.allowEdit) {
      return res.status(403).json({ success: false, error: 'Editing is disabled by teacher.' });
    }

    const [rows] = await pool.query('SELECT admission_no FROM admissions WHERE LOWER(TRIM(admission_no)) = ?', [targetAdmNo.toLowerCase()]);
    if (rows.length === 0) return res.status(404).json({ success: false, error: 'Student not found' });
    const exactAdmNo = rows[0].admission_no;

    const editableKeys = [
      'full_name', 'dob', 'father_name', 'phone', 'guardian_phone',
      'aadhaar_no', 'address', 'place', 'pin', 'district', 'state',
      'school_class', 'madrasa_class', 'is_muthallim', 'prev_institution', 'prev_place'
    ];

    const updates = [];
    const params = [];

    editableKeys.forEach(key => {
      if (perms.allowedFields.includes(key) && req.body[key] !== undefined) {
        updates.push(`${key} = ?`);
        params.push(String(req.body[key]).trim());
      }
    });

    if (perms.allowedFields.includes('photo_file') && req.file) {
      const b64Photo = fileToBase64(req.file);
      if (b64Photo) {
        updates.push('photo_file = ?');
        params.push(b64Photo);
      }
    }

    if (updates.length > 0) {
      params.push(exactAdmNo);
      await pool.query(`UPDATE admissions SET ${updates.join(', ')} WHERE admission_no = ?`, params);

      const studentSyncKeys = ['full_name', 'dob', 'phone'];
      const stUpdates = [];
      const stParams = [];
      studentSyncKeys.forEach(k => {
        if (perms.allowedFields.includes(k) && req.body[k] !== undefined) {
          stUpdates.push(`${k} = ?`);
          stParams.push(String(req.body[k]).trim());
        }
      });
      if (stUpdates.length > 0) {
        stParams.push(exactAdmNo);
        await pool.query(`UPDATE students SET ${stUpdates.join(', ')} WHERE admission_no = ?`, stParams);
      }
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ==========================================
// 5. STUDENT ID CARD & LOGOUT
// ==========================================
router.get('/my-id-card', async (req, res) => {
  if (!req.session || !req.session.student) return res.redirect('/student-login');
  const targetAdmNo = String(req.session.student.admission_no || '').trim();

  try {
    const [[aRows], [bRows], portalCfg, idTpl, idBranding] = await Promise.all([
      pool.query('SELECT * FROM admissions WHERE LOWER(TRIM(admission_no)) = ?', [targetAdmNo.toLowerCase()]),
      pool.query('SELECT * FROM batches'),
      getConfigJson('portal_config', DEFAULT_PORTAL_CFG),
      getConfigJson('id_config', {}),
      getDbBranding('id_branding', typeof getIdBrandingUrls === 'function' ? getIdBrandingUrls : getBrandingUrls)
    ]);

    const perms = getEffectiveStudentPerms(portalCfg, targetAdmNo);
    if (!perms.showIdCard) {
      return res.status(403).send('<h3 style="font-family:sans-serif;text-align:center;margin-top:40px;">ID Card view is currently disabled by Administrator.</h3>');
    }

    if (aRows.length === 0) return res.status(404).send('Student record not found!');
    const admRow = aRows[0];

    const batchMap = {};
    bRows.forEach(r => { batchMap[r.id] = r.name; });

    const rawB = String(admRow.batch_id || '').split(',').map(x => x.trim()).filter(Boolean);
    const batchNames = rawB.map(id => batchMap[id]).filter(Boolean);

    const student = {
      admission_no: admRow.admission_no || '',
      roll_no: admRow.roll_no || '',
      full_name: admRow.full_name || '',
      dob: admRow.dob || '',
      father_name: admRow.father_name || '',
      phone: admRow.phone || '',
      guardian_phone: admRow.guardian_phone || '',
      aadhaar_no: admRow.aadhaar_no || '',
      photo_file: admRow.photo_file || '',
      address: admRow.address || '',
      place: admRow.place || '',
      pin: admRow.pin || '',
      district: admRow.district || '',
      state: admRow.state || '',
      school_class: admRow.school_class || '',
      madrasa_class: admRow.madrasa_class || '',
      main_batch_name: batchNames[0] || 'No Batch',
      batch_name: batchNames.join(', ') || 'No Batch',
      created_at: admRow.created_at || ''
    };

    res.render('student_id_card', { student, idBranding, idTpl });
  } catch (err) {
    res.status(500).send('Error loading ID Card: ' + err.message);
  }
});

router.get('/student-logout', (req, res) => {
  delete req.session.student;
  res.redirect('/student-login');
});

// ==========================================
// 6. STUDENT SELF PASSWORD CHANGE (WITH CURRENT PASSWORD CHECK)
// ==========================================
router.post('/api/my-password-change', async (req, res) => {
  if (!req.session || !req.session.student) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  const targetAdmNo = String(req.session.student.admission_no || '').trim();
  const currentPassword = String(req.body.current_password || '').trim();
  const newPassword = String(req.body.new_password || '').trim();

  if (!currentPassword) {
    return res.status(400).json({ success: false, error: 'Please enter your current password.' });
  }
  if (!newPassword || newPassword.length < 4) {
    return res.status(400).json({ success: false, error: 'New password must be at least 4 characters.' });
  }

  try {
    const portalCfg = await getConfigJson('portal_config', DEFAULT_PORTAL_CFG);
    const perms = getEffectiveStudentPerms(portalCfg, targetAdmNo);

    if (!perms.allowPasswordChange) {
      return res.status(403).json({ success: false, error: 'Password change is disabled by teacher.' });
    }

    const [rows] = await pool.query('SELECT * FROM admissions WHERE LOWER(TRIM(admission_no)) = ?', [targetAdmNo.toLowerCase()]);
    if (rows.length === 0) return res.status(404).json({ success: false, error: 'Student not found' });

    const row = rows[0];
    const actualAdmNo = String(row.admission_no || '').trim();
    const savedSecret = String(row.password_hash || row.password || '').trim();

    let isCurrentMatch = false;
    if (savedSecret !== '') {
      isCurrentMatch = await verifyPassword(currentPassword, savedSecret);
    } else {
      isCurrentMatch = (currentPassword.toLowerCase() === actualAdmNo.toLowerCase());
    }

    if (!isCurrentMatch) {
      return res.status(400).json({ success: false, error: 'Current password is incorrect!' });
    }

    const hashed = await hashPassword(newPassword);
    await pool.query('UPDATE admissions SET password = ? WHERE admission_no = ?', [hashed, actualAdmNo]);
    await pool.query('UPDATE students SET password = ? WHERE admission_no = ?', [hashed, actualAdmNo]);

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;