const mysql = require('mysql2/promise');
require('dotenv').config();

const pool = mysql.createPool({
  host: process.env.TIDB_HOST,
  port: process.env.TIDB_PORT || 4000,
  user: process.env.TIDB_USER,
  password: process.env.TIDB_PASSWORD,
  database: process.env.TIDB_DATABASE || 'maslak_hajar',
  ssl: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  connectTimeout: 30000
});

// അടുത്ത Admission Number (ഉദാ: ADM286) കണ്ടുപിടിക്കാൻ
async function generateNextAdmissionNo() {
  const [admRows] = await pool.query('SELECT admission_no FROM admissions');
  const [stuRows] = await pool.query('SELECT admission_no FROM students');

  let maxNum = 200;
  [...admRows, ...stuRows].forEach(r => {
    const match = String(r.admission_no || '').match(/\d+/);
    if (match) {
      const num = parseInt(match[0], 10);
      if (num > maxNum) maxNum = num;
    }
  });
  return `ADM${maxNum + 1}`;
}

// Roll Number മാറ്റുമ്പോൾ ബാക്കിയുള്ളവ ക്രമീകരിക്കാൻ
async function syncAndReorderRolls(targetAdmNo, newRollStr) {
  const newRoll = parseInt(newRollStr, 10);
  if (isNaN(newRoll) || newRoll < 1) return;

  const [students] = await pool.query('SELECT admission_no, roll_no FROM students WHERE status = "active"');
  const others = students
    .filter(s => String(s.admission_no).trim() !== targetAdmNo && s.roll_no && !isNaN(parseInt(s.roll_no, 10)))
    .sort((a, b) => parseInt(a.roll_no, 10) - parseInt(b.roll_no, 10));

  let current = 1;
  for (const stu of others) {
    if (current === newRoll) current++;
    if (String(stu.roll_no) !== String(current)) {
      await pool.query('UPDATE students SET roll_no = ? WHERE admission_no = ?', [String(current), stu.admission_no]);
      await pool.query('UPDATE admissions SET roll_no = ? WHERE admission_no = ?', [String(current), stu.admission_no]);
    }
    current++;
  }
}

module.exports = { pool, generateNextAdmissionNo, syncAndReorderRolls };