const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
async function upsertAppConfig(key, objData) {
  const jsonStr = JSON.stringify(objData);
  const [existing] = await pool.query('SELECT config_key FROM app_configs WHERE config_key = ?', [key]);
  if (existing.length > 0) {
    await pool.query('UPDATE app_configs SET config_json = ? WHERE config_key = ?', [jsonStr, key]);
  } else {
    await pool.query('INSERT INTO app_configs (config_key, config_json) VALUES (?, ?)', [key, jsonStr]);
  }
}

async function getDbBranding(key, fallbackFn) {
  const fallback = fallbackFn ? fallbackFn() : { headerUrl: '', footerUrl: '' };
  const [rows] = await pool.query('SELECT config_json FROM app_configs WHERE config_key = ?', [key]);
  if (rows.length > 0 && rows[0].config_json) {
    try {
      const dbData = JSON.parse(rows[0].config_json);
      return {
        headerUrl: dbData.headerUrl || fallback.headerUrl || '',
        footerUrl: dbData.footerUrl || fallback.footerUrl || ''
      };
    } catch (e) {}
  }
  return fallback;
}
const { pool, generateNextAdmissionNo } = require('../config/db');
const {
  uploadDir, admUploads, brandingUpload, idBrandingUpload,
  getBrandingUrls, getIdBrandingUrls
} = require('../config/upload');
const { requireAuth, requireStaffOrOwnStudent, checkAdmission, hashPassword } = require('../middleware/auth');

router.get('/apply', async (req, res) => {
  try {
    const branding = getBrandingUrls();
    res.render('apply_admission', { branding });
  } catch (err) {
    res.status(500).send('Error loading admission form: ' + err.message);
  }
});

router.post('/api/public-admissions', admUploads, async (req, res) => {
  try {
    const {
      full_name, dob, father_name, phone, guardian_phone, aadhaar_no,
      address, place, pin, district, state, is_muthallim, prev_institution, prev_place,
      school_class, madrasa_class, password
    } = req.body;

    if (
      !full_name || !dob || !father_name || !aadhaar_no ||
      !phone || !guardian_phone || !pin || !place ||
      !district || !state || !address || !madrasa_class || !school_class || !password
    ) {
      return res.status(400).json({ success: false, error: 'Please fill in all required fields!' });
    }

    if (is_muthallim === 'yes' && (!prev_institution || !prev_place)) {
      return res.status(400).json({ success: false, error: 'Please enter Previous Institution Name and Place!' });
    }

    if (!req.files?.photo?.[0] || !req.files?.aadhaar_doc?.[0]) {
      return res.status(400).json({ success: false, error: 'Please upload both Student Photo and Aadhaar Document!' });
    }

    const appId = `APP-${Date.now()}`;
    const photoPath = `/uploads/${req.files.photo[0].filename}`;
    const aadhaarPath = `/uploads/${req.files.aadhaar_doc[0].filename}`;
    const hashedPassword = await hashPassword(password);

    await pool.query(
      `INSERT INTO online_admissions (app_id, full_name, dob, father_name, address, place, pin, district, state, is_muthallim, prev_institution, prev_place, school_class, madrasa_class, aadhaar_no, aadhaar_file, photo_file, phone, guardian_phone, password, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        appId, full_name.trim(), String(dob).trim(), father_name.trim(), address.trim(), place.trim(),
        String(pin).trim(), district.trim(), state.trim(), is_muthallim === 'yes' ? 'yes' : 'no',
        is_muthallim === 'yes' ? prev_institution.trim() : '', is_muthallim === 'yes' ? prev_place.trim() : '',
        String(school_class).trim(), String(madrasa_class).trim(), String(aadhaar_no).trim(),
        aadhaarPath, photoPath, String(phone).trim(), String(guardian_phone).trim(), hashedPassword,
        new Date().toISOString().split('T')[0]
      ]
    );

    res.json({ success: true, app_id: appId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/online-admissions/:appId/approve', requireAuth, checkAdmission, async (req, res) => {
  try {
    const targetAppId = String(req.params.appId).trim();
    const [oRows] = await pool.query('SELECT * FROM online_admissions WHERE app_id = ?', [targetAppId]);
    if (oRows.length === 0) return res.status(404).json({ success: false, error: 'Online application not found!' });

    const appRow = oRows[0];
    const permanentAdmNo = await generateNextAdmissionNo();
    const finalPassword = appRow.password || await hashPassword(permanentAdmNo);

    await pool.query(
      `INSERT INTO admissions (admission_no, roll_no, full_name, dob, father_name, address, place, pin, district, state, is_muthallim, prev_institution, prev_place, aadhaar_no, aadhaar_file, photo_file, phone, guardian_phone, batch_id, password, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        permanentAdmNo, '', appRow.full_name || '', appRow.dob || '', appRow.father_name || '',
        appRow.address || '', appRow.place || '', appRow.pin || '', appRow.district || '', appRow.state || '',
        appRow.is_muthallim || 'no', appRow.prev_institution || '', appRow.prev_place || '',
        appRow.aadhaar_no || '', appRow.aadhaar_file || '', appRow.photo_file || '',
        appRow.phone || '', appRow.guardian_phone || '', '', finalPassword, 'pending',
        new Date().toISOString().split('T')[0]
      ]
    );

    await pool.query('DELETE FROM online_admissions WHERE app_id = ?', [targetAppId]);
    res.json({ success: true, admission_no: permanentAdmNo });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/online-admissions/:appId', requireAuth, checkAdmission, async (req, res) => {
  try {
    await pool.query('DELETE FROM online_admissions WHERE app_id = ?', [String(req.params.appId).trim()]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/admission-branding', requireAuth, checkAdmission, brandingUpload, (req, res) => {
  try {
    if (req.files?.print_header?.[0]) {
      fs.readdirSync(uploadDir)
        .filter(f => f.startsWith('print_header.') && f !== req.files.print_header[0].filename)
        .forEach(f => fs.unlinkSync(path.join(uploadDir, f)));
    }
    if (req.files?.print_footer?.[0]) {
      fs.readdirSync(uploadDir)
        .filter(f => f.startsWith('print_footer.') && f !== req.files.print_footer[0].filename)
        .forEach(f => fs.unlinkSync(path.join(uploadDir, f)));
    }
    res.json({ success: true, ...getBrandingUrls() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/admissions', requireAuth, checkAdmission, async (req, res) => {
  try {
    const [[aRows], [sRows], [bRows], [oRows], [cfgRows], nextAdmissionNo] = await Promise.all([
      pool.query('SELECT * FROM admissions WHERE TRIM(full_name) != ""'),
      pool.query('SELECT admission_no, roll_no, batch_id FROM students'),
      pool.query('SELECT * FROM batches'),
      pool.query('SELECT * FROM online_admissions WHERE TRIM(full_name) != ""'),
      pool.query('SELECT config_json FROM app_configs WHERE config_key = "form_config"'),
      generateNextAdmissionNo()
    ]);

    const batchMap = {};
    const batches = bRows.map(r => {
      batchMap[r.id] = r.name;
      return { id: r.id, name: r.name };
    }).sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    const stuInfoMap = {};
    sRows.forEach(r => {
      const adm = String(r.admission_no || '').trim();
      if (adm) {
        stuInfoMap[adm] = {
          roll_no: String(r.roll_no || '').trim(),
          batch_id: String(r.batch_id || '').trim()
        };
      }
    });

    const allStudents = aRows.map(r => {
      const admNo = String(r.admission_no || '').trim();
      const effectiveBatchId = (stuInfoMap[admNo] && stuInfoMap[admNo].batch_id) || String(r.batch_id || '').trim();
      const effectiveRollNo = (stuInfoMap[admNo] && stuInfoMap[admNo].roll_no) || String(r.roll_no || '').trim();
      const rawBatchIds = effectiveBatchId.split(',').map(id => id.trim()).filter(Boolean);
      const batchNamesList = rawBatchIds.map(id => batchMap[id]).filter(Boolean);

      return {
        admission_no: admNo,
        roll_no: effectiveRollNo,
        full_name: r.full_name,
        dob: r.dob || '',
        father_name: r.father_name || '',
        phone: r.phone || '',
        guardian_phone: r.guardian_phone || '',
        aadhaar_no: r.aadhaar_no || '',
        aadhaar_file: r.aadhaar_file || '',
        photo_file: r.photo_file || '',
        address: r.address || '',
        place: r.place || '',
        pin: r.pin || '',
        district: r.district || '',
        state: r.state || '',
        is_muthallim: r.is_muthallim || 'no',
        prev_institution: r.prev_institution || '',
        prev_place: r.prev_place || '',
        school_class: '',
        madrasa_class: '',
        batch_id: effectiveBatchId,
        batch_name: batchNamesList.join(', ') || 'No Batch',
        status: (r.status || 'pending').trim().toLowerCase()
      };
    }).reverse();

    const onlineApplications = oRows.map((r, i) => ({
      app_id: String(r.app_id || `ROW-${i + 1}`).trim(),
      full_name: r.full_name,
      dob: r.dob || '',
      father_name: r.father_name || '',
      phone: r.phone || '',
      guardian_phone: r.guardian_phone || '',
      aadhaar_no: r.aadhaar_no || '',
      aadhaar_file: r.aadhaar_file || '',
      photo_file: r.photo_file || '',
      address: r.address || '',
      place: r.place || '',
      pin: r.pin || '',
      district: r.district || '',
      state: r.state || '',
      is_muthallim: r.is_muthallim || 'no',
      prev_institution: r.prev_institution || '',
      prev_place: r.prev_place || '',
      school_class: r.school_class || '',
      madrasa_class: r.madrasa_class || '',
      created_at: r.created_at || ''
    })).reverse();

    let savedFormTpl = {};
    if (cfgRows.length > 0 && cfgRows[0].config_json) {
      try { savedFormTpl = JSON.parse(cfgRows[0].config_json); } catch (e) {}
    }

    const branding = getBrandingUrls();
    res.render('admission', { batches, allStudents, onlineApplications, nextAdmissionNo, branding, savedFormTpl });
  } catch (err) {
    res.status(500).send("Database Error: " + err.message);
  }
});

router.post('/api/admissions', requireAuth, checkAdmission, admUploads, async (req, res) => {
  try {
    const {
      full_name, dob, father_name, phone, guardian_phone, aadhaar_no,
      address, place, pin, district, state, is_muthallim, prev_institution, prev_place,
      password, status
    } = req.body;

    if (!full_name || !dob) return res.status(400).json({ success: false, error: 'Full Name and Date of Birth are required!' });

    const permanentAdmNo = await generateNextAdmissionNo();
    const rawPass = password ? String(password).trim() : permanentAdmNo;
    const hashedPassword = await hashPassword(rawPass);

    const photoPath = req.files?.photo?.[0] ? `/uploads/${req.files.photo[0].filename}` : '';
    const aadhaarPath = req.files?.aadhaar_doc?.[0] ? `/uploads/${req.files.aadhaar_doc[0].filename}` : '';

    await pool.query(
      `INSERT INTO admissions (admission_no, roll_no, full_name, dob, father_name, address, place, pin, district, state, is_muthallim, prev_institution, prev_place, aadhaar_no, aadhaar_file, photo_file, phone, guardian_phone, batch_id, password, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        permanentAdmNo, '', full_name.trim(), String(dob).trim(), father_name ? father_name.trim() : '',
        address ? address.trim() : '', place ? place.trim() : '', pin ? String(pin).trim() : '',
        district ? district.trim() : '', state ? state.trim() : '', is_muthallim === 'yes' ? 'yes' : 'no',
        (is_muthallim === 'yes' && prev_institution) ? prev_institution.trim() : '',
        (is_muthallim === 'yes' && prev_place) ? prev_place.trim() : '',
        aadhaar_no ? String(aadhaar_no).trim() : '', aadhaarPath, photoPath,
        phone ? String(phone).trim() : '', guardian_phone ? String(guardian_phone).trim() : '',
        '', hashedPassword, status === 'draft' ? 'draft' : 'pending',
        new Date().toISOString().split('T')[0]
      ]
    );

    res.json({ success: true, admission_no: permanentAdmNo });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/admissions/:admNo', requireAuth, checkAdmission, admUploads, async (req, res) => {
  try {
    const targetAdmNo = String(req.params.admNo).trim();
    const {
      full_name, dob, father_name, phone, guardian_phone, aadhaar_no,
      address, place, pin, district, state, is_muthallim, prev_institution, prev_place,
      password, status
    } = req.body;

    const [aRows] = await pool.query('SELECT * FROM admissions WHERE admission_no = ?', [targetAdmNo]);
    if (aRows.length === 0) return res.status(404).json({ success: false, error: 'Admission record not found!' });
    const admRow = aRows[0];

    const photoPath = req.files?.photo?.[0] ? `/uploads/${req.files.photo[0].filename}` : admRow.photo_file;
    const aadhaarPath = req.files?.aadhaar_doc?.[0] ? `/uploads/${req.files.aadhaar_doc[0].filename}` : admRow.aadhaar_file;
    const newPassword = (password && password.trim() !== '') ? await hashPassword(password) : admRow.password;
    const finalStatus = status || admRow.status;

    await pool.query(
      `UPDATE admissions SET full_name=?, dob=?, father_name=?, phone=?, guardian_phone=?, aadhaar_no=?,
       address=?, place=?, pin=?, district=?, state=?, is_muthallim=?, prev_institution=?, prev_place=?,
       password=?, status=?, photo_file=?, aadhaar_file=? WHERE admission_no=?`,
      [
        full_name.trim(), String(dob).trim(), father_name ? father_name.trim() : '',
        phone ? String(phone).trim() : '', guardian_phone ? String(guardian_phone).trim() : '',
        aadhaar_no ? String(aadhaar_no).trim() : '', address ? address.trim() : '',
        place ? place.trim() : '', pin ? String(pin).trim() : '', district ? district.trim() : '',
        state ? state.trim() : '', is_muthallim === 'yes' ? 'yes' : 'no',
        (is_muthallim === 'yes' && prev_institution) ? prev_institution.trim() : '',
        (is_muthallim === 'yes' && prev_place) ? prev_place.trim() : '',
        newPassword, finalStatus, photoPath || '', aadhaarPath || '', targetAdmNo
      ]
    );

    if (finalStatus === 'active') {
      await pool.query(
        'UPDATE students SET full_name=?, dob=?, phone=?, password=? WHERE admission_no=?',
        [full_name.trim(), String(dob).trim(), phone ? String(phone).trim() : '', newPassword, targetAdmNo]
      );
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/admissions/:admNo/status', requireAuth, checkAdmission, async (req, res) => {
  try {
    const targetAdmNo = String(req.params.admNo).trim();
    const status = String(req.body.status || '').trim().toLowerCase();

    const [aRows] = await pool.query('SELECT * FROM admissions WHERE admission_no = ?', [targetAdmNo]);
    if (aRows.length === 0) return res.status(404).json({ success: false, error: 'Admission record not found!' });
    const admRow = aRows[0];

    if (status === 'active') {
      const [sRows] = await pool.query('SELECT * FROM students WHERE admission_no = ?', [targetAdmNo]);
      const existingStu = sRows[0];

      const effectiveBatchId = (existingStu ? existingStu.batch_id : '') || admRow.batch_id || '';
      const effectiveRollNo = (existingStu ? existingStu.roll_no : '') || admRow.roll_no || '';
      const defaultPass = admRow.password || await hashPassword(targetAdmNo);

      await pool.query(
        'UPDATE admissions SET status = "active", batch_id = ?, roll_no = ? WHERE admission_no = ?',
        [effectiveBatchId, effectiveRollNo, targetAdmNo]
      );

      if (existingStu) {
        await pool.query(
          'UPDATE students SET status = "active", full_name = ?, roll_no = ?, dob = ?, phone = ?, batch_id = ?, password = ? WHERE admission_no = ?',
          [admRow.full_name, effectiveRollNo, admRow.dob || '', admRow.phone || '', effectiveBatchId, defaultPass, targetAdmNo]
        );
      } else {
        await pool.query(
          'INSERT INTO students (id, admission_no, roll_no, full_name, dob, phone, batch_id, password, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, "active")',
          [Date.now().toString(), targetAdmNo, effectiveRollNo, admRow.full_name, admRow.dob || '', admRow.phone || '', effectiveBatchId, defaultPass]
        );
      }
    } else {
      const finalSt = status === 'completed' ? 'completed' : 'pending';
      await pool.query('UPDATE admissions SET status = ? WHERE admission_no = ?', [finalSt, targetAdmNo]);
      await pool.query('DELETE FROM students WHERE admission_no = ?', [targetAdmNo]);
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/admissions/:admNo', requireAuth, checkAdmission, async (req, res) => {
  try {
    const targetAdmNo = String(req.params.admNo).trim();
    await pool.query('DELETE FROM admissions WHERE admission_no = ?', [targetAdmNo]);
    await pool.query('DELETE FROM students WHERE admission_no = ?', [targetAdmNo]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

async function renderUnifiedStudio(req, res, initialTab = 'form') {
  try {
    const [[aRows], [bRows], [cfgRows]] = await Promise.all([
      pool.query('SELECT * FROM admissions WHERE TRIM(full_name) != ""'),
      pool.query('SELECT * FROM batches'),
      pool.query('SELECT config_key, config_json FROM app_configs WHERE config_key IN ("form_config", "id_config")')
    ]);

    const batchMap = {};
    const batches = bRows.map(r => {
      batchMap[r.id] = r.name;
      return { id: r.id, name: r.name };
    }).sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    let allStudents = aRows.map(r => {
      const rawBatchIds = String(r.batch_id || '').split(',').map(id => id.trim()).filter(Boolean);
      const batchNamesList = rawBatchIds.map(id => batchMap[id]).filter(Boolean);
      return {
        admission_no: String(r.admission_no || '').trim(),
        roll_no: r.roll_no || '',
        full_name: r.full_name,
        dob: r.dob || '',
        father_name: r.father_name || '',
        phone: r.phone || '',
        guardian_phone: r.guardian_phone || '',
        aadhaar_no: r.aadhaar_no || '',
        photo_file: r.photo_file || '',
        address: r.address || '',
        place: r.place || '',
        pin: r.pin || '',
        district: r.district || '',
        state: r.state || '',
        school_class: '',
        madrasa_class: '',
        batch_id: r.batch_id || '',
        main_batch_name: batchNamesList[0] || 'No Batch',
        batch_name: batchNamesList.join(', ') || 'No Batch',
        created_at: r.created_at || new Date().toISOString().split('T')[0],
        status: (r.status || 'pending').trim().toLowerCase()
      };
    }).reverse();

    const isStudentView = Boolean(!req.session?.user && req.session?.student);
    if (isStudentView) {
      const myAdmNo = String(req.session.student.admission_no || '').trim().toLowerCase();
      allStudents = allStudents.filter(s => s.admission_no.toLowerCase() === myAdmNo);
    }

    let savedFormTpl = {};
    let savedIdTpl = {};
    cfgRows.forEach(c => {
      try {
        if (c.config_key === 'form_config' && c.config_json) savedFormTpl = JSON.parse(c.config_json);
        if (c.config_key === 'id_config' && c.config_json) savedIdTpl = JSON.parse(c.config_json);
      } catch (e) {}
    });

    const branding = getBrandingUrls();
    const idBranding = getIdBrandingUrls();

    res.render('unified_studio', { initialTab, batches, allStudents, branding, idBranding, savedFormTpl, savedIdTpl, isStudentView });
  } catch (err) {
    res.status(500).send('Error loading Design Studio: ' + err.message);
  }
}

router.get('/id-cards', requireStaffOrOwnStudent, (req, res) => renderUnifiedStudio(req, res, 'id'));
router.get('/admission-form-studio', requireAuth, checkAdmission, (req, res) => renderUnifiedStudio(req, res, 'form'));

router.post('/api/admission-branding', requireAuth, checkAdmission, brandingUpload, async (req, res) => {
  try {
    const current = await getDbBranding('form_branding', getBrandingUrls);
    if (req.files?.print_header?.[0]) {
      const f = req.files.print_header[0];
      const b64 = fs.readFileSync(f.path).toString('base64');
      current.headerUrl = `data:${f.mimetype};base64,${b64}`;
      try { fs.unlinkSync(f.path); } catch (e) {}
    }
    if (req.files?.print_footer?.[0]) {
      const f = req.files.print_footer[0];
      const b64 = fs.readFileSync(f.path).toString('base64');
      current.footerUrl = `data:${f.mimetype};base64,${b64}`;
      try { fs.unlinkSync(f.path); } catch (e) {}
    }
    await upsertAppConfig('form_branding', current);
    res.json({ success: true, ...current });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/id-card-branding', requireAuth, checkAdmission, idBrandingUpload, async (req, res) => {
  try {
    const current = await getDbBranding('id_branding', getIdBrandingUrls);
    if (req.files?.id_card_header?.[0]) {
      const f = req.files.id_card_header[0];
      const b64 = fs.readFileSync(f.path).toString('base64');
      current.headerUrl = `data:${f.mimetype};base64,${b64}`;
      try { fs.unlinkSync(f.path); } catch (e) {}
    }
    if (req.files?.id_card_footer?.[0]) {
      const f = req.files.id_card_footer[0];
      const b64 = fs.readFileSync(f.path).toString('base64');
      current.footerUrl = `data:${f.mimetype};base64,${b64}`;
      try { fs.unlinkSync(f.path); } catch (e) {}
    }
    await upsertAppConfig('id_branding', current);
    res.json({ success: true, ...current });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
router.post('/api/id-card-template', requireAuth, checkAdmission, async (req, res) => {
  try {
    const jsonStr = JSON.stringify(req.body);
    const [existing] = await pool.query('SELECT config_key FROM app_configs WHERE config_key = "id_config"');
    if (existing.length > 0) {
      await pool.query('UPDATE app_configs SET config_json = ? WHERE config_key = "id_config"', [jsonStr]);
    } else {
      await pool.query('INSERT INTO app_configs (config_key, config_json) VALUES ("id_config", ?)', [jsonStr]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/admission-form-template', requireAuth, checkAdmission, async (req, res) => {
  try {
    const jsonStr = JSON.stringify(req.body);
    const [existing] = await pool.query('SELECT config_key FROM app_configs WHERE config_key = "form_config"');
    if (existing.length > 0) {
      await pool.query('UPDATE app_configs SET config_json = ? WHERE config_key = "form_config"', [jsonStr]);
    } else {
      await pool.query('INSERT INTO app_configs (config_key, config_json) VALUES ("form_config", ?)', [jsonStr]);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});
module.exports = router;