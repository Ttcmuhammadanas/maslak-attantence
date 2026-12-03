const bcrypt = require('bcryptjs');

function isProtectedAdmin(row) {
  if (!row) return false;
  const role = String(row.role || '').trim().toLowerCase();
  const uname = String(row.username || '').trim().toLowerCase();
  return role === 'super_admin' || role === 'admin' || uname === 'admin';
}

// Super Admin ലോഗിൻ ചെയ്യുമ്പോൾ സെഷനിലും എല്ലാ പെർമിഷനുകളും 1 ആക്കി ഉറപ്പാക്കുന്നു
function ensureAdminAllPerms(req) {
  if (req.session && req.session.user && isProtectedAdmin(req.session.user)) {
    req.session.user.can_attendance = 1;
    req.session.user.can_update = 1;
    req.session.user.can_manage = 1;
    req.session.user.can_attendanceveiw = 1;
    req.session.user.can_studet = 1;
    req.session.user.can_admission = 1;
    req.session.user.can_studio = 1;
    req.session.user.can_biometric = 1;
    req.session.user.allowed_batch = 'all';
    req.session.user.allowed_subject = 'all';
  }
}

async function hashPassword(plainPassword) {
  const salt = await bcrypt.genSalt(10);
  return await bcrypt.hash(String(plainPassword).trim(), salt);
}

async function verifyPassword(inputPassword, storedPassword) {
  const cleanInput = String(inputPassword || '').trim();
  const cleanStored = String(storedPassword || '').trim();
  if (!cleanStored) return false;
  if (cleanStored.startsWith('$2a$') || cleanStored.startsWith('$2b$')) {
    return await bcrypt.compare(cleanInput, cleanStored);
  }
  return cleanInput === cleanStored;
}

function requireStaffOrOwnStudent(req, res, next) {
  // 1. Staff / Admin logged in
  if (req.session && req.session.user) {
    ensureAdminAllPerms(req);
    if (
      isProtectedAdmin(req.session.user) ||
      req.session.user.can_admission == 1 ||
      req.session.user.can_studet == 1 ||
      req.session.user.can_studio == 1 ||
      req.session.user.can_manage == 1
    ) {
      return next();
    }
    return res.status(403).send('Access Denied: You do not have permission to view ID Cards.');
  }

  // 2. Student logged in
  if (req.session && req.session.student) {
    const myAdm = String(req.session.student.admission_no || '').trim().toLowerCase();
    const reqAdms = String(req.query.adms || req.query.admNo || req.params.admission_no || '').trim().toLowerCase();

    if (!reqAdms || reqAdms === myAdm) {
      return next();
    }
    return res.status(403).send('Access Denied: You can only view your own documents.');
  }

  // 3. Not logged in
  return res.redirect('/login');
}

function requireAuth(req, res, next) {
  if (req.session && req.session.user) {
    ensureAdminAllPerms(req);
    next();
  } else {
    res.redirect('/login');
  }
}

function checkManage(req, res, next) {
  if (req.session && req.session.user && (isProtectedAdmin(req.session.user) || req.session.user.can_manage == 1)) {
    return next();
  }
  res.status(403).send("Access Denied: You do not have permission to view this page.");
}

function checkStudent(req, res, next) {
  if (req.session && req.session.user && (isProtectedAdmin(req.session.user) || req.session.user.can_studet == 1)) {
    return next();
  }
  res.status(403).send("Access Denied: You do not have permission to manage students.");
}

function checkAdmission(req, res, next) {
  if (req.session && req.session.user && (isProtectedAdmin(req.session.user) || req.session.user.can_admission == 1)) {
    return next();
  }
  res.status(403).send("Access Denied: You do not have permission to manage admissions.");
}

function checkStudio(req, res, next) {
  if (req.session && req.session.user && (isProtectedAdmin(req.session.user) || req.session.user.can_studio == 1)) {
    return next();
  }
  res.status(403).send("Access Denied: You do not have permission to access Design Studio.");
}

function checkAttendance(req, res, next) {
  if (req.session && req.session.user && (isProtectedAdmin(req.session.user) || req.session.user.can_attendance == 1)) {
    return next();
  }
  res.status(403).send("Access Denied: You do not have permission to mark attendance.");
}

function checkAttendanceView(req, res, next) {
  if (req.session && req.session.user && (isProtectedAdmin(req.session.user) || req.session.user.can_attendanceveiw == 1)) {
    return next();
  }
  res.status(403).send("Access Denied: You do not have permission to view attendance reports.");
}

module.exports = {
  isProtectedAdmin,
  ensureAdminAllPerms,
  hashPassword,
  verifyPassword,
  requireAuth,
  requireStaffOrOwnStudent,
  checkManage,
  checkStudent,
  checkAdmission,
  checkStudio,
  checkAttendance,
  checkAttendanceView
};
