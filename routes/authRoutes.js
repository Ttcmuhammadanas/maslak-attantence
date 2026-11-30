const express = require('express');
const router = express.Router();
const { pool } = require('../config/db');
const { requireAuth, verifyPassword } = require('../middleware/auth');
const {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

const rpID = process.env.RP_ID || 'localhost';
const origin = process.env.ORIGIN || `http://${rpID}:3000`;

function setUserSession(req, matchedUser) {
  req.session.user = {
    id: matchedUser.id,
    name: matchedUser.name || matchedUser.username,
    username: matchedUser.username,
    phone: matchedUser.phone || '',
    can_attendance: parseInt(matchedUser.can_attendance || 0),
    can_manage: parseInt(matchedUser.can_manage || 0),
    can_attendanceveiw: parseInt(matchedUser.can_attendanceveiw || 0),
    can_studet: parseInt(matchedUser.can_studet || 0),
    can_admission: parseInt(matchedUser.can_admission || 0),
    can_studio: parseInt(matchedUser.can_studio || 0),
    role: String(matchedUser.role || 'sub_admin').trim(),
    allowed_batch: String(matchedUser.allowed_batch || 'all').trim(),
    allowed_subject: String(matchedUser.allowed_subject || 'all').trim(),
    can_update: matchedUser.can_update !== null && matchedUser.can_update !== undefined
      ? parseInt(matchedUser.can_update)
      : 1
  };
}

router.get('/', (req, res) => res.redirect('/login'));

router.get('/dashboard', requireAuth, async (req, res) => {
  try {
    const [[{ totalStudents }]] = await pool.query('SELECT COUNT(*) AS totalStudents FROM students WHERE LOWER(status) = "active"');
    const [[{ totalSubjects }]] = await pool.query('SELECT COUNT(*) AS totalSubjects FROM subjects WHERE TRIM(name) != ""');
    const [[{ totalClassesConducted }]] = await pool.query('SELECT COUNT(DISTINCT CONCAT(date, "_", batch_id, "_", subject_id)) AS totalClassesConducted FROM attendance WHERE date != "" AND subject_id != ""');

    res.render('dashboard', { totalStudents, totalSubjects, totalClassesConducted });
  } catch (err) {
    res.status(500).send("Database Error: " + err.message);
  }
});

router.get('/login', (req, res) => {
  if (req.session && req.session.user) return res.redirect('/dashboard');
  res.render('login', { error: null });
});

router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  try {
    const [rows] = await pool.query('SELECT * FROM users WHERE TRIM(username) = ?', [String(username || '').trim()]);
    const matchedUser = rows[0];

    if (matchedUser && await verifyPassword(password, matchedUser.password)) {
      setUserSession(req, matchedUser);
      res.redirect('/dashboard');
    } else {
      res.render('login', { error: 'Invalid username or password!' });
    }
  } catch (err) {
    res.status(500).render('login', { error: 'Server Error: ' + err.message });
  }
});

// BIOMETRIC ROUTES
router.post('/biometric/register-options', requireAuth, async (req, res) => {
  try {
    const username = req.session.user.username;
    const options = await generateRegistrationOptions({
      rpName: 'Attendance System',
      rpID,
      userName: username,
      attestationType: 'none',
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
      },
    });
    req.session.currentChallenge = options.challenge;
    res.json(options);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/biometric/register-verify', requireAuth, async (req, res) => {
  const username = req.session.user.username;
  const expectedChallenge = req.session.currentChallenge;

  try {
    const verification = await verifyRegistrationResponse({
      response: req.body.credential,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
    });

    if (verification.verified && verification.registrationInfo) {
      const { credential } = verification.registrationInfo;
      const bioData = JSON.stringify({
        id: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64'),
        counter: credential.counter,
      });

      const [result] = await pool.query('UPDATE users SET biometric_data = ? WHERE TRIM(username) = ?', [bioData, String(username).trim()]);
      if (result.affectedRows > 0) return res.json({ verified: true });
      return res.status(404).json({ verified: false, error: 'User not found' });
    }
    res.status(400).json({ verified: false, error: 'Verification failed' });
  } catch (error) {
    res.status(400).json({ verified: false, error: error.message });
  }
});

router.post('/biometric/login-options', async (req, res) => {
  const { username } = req.body;
  try {
    const [rows] = await pool.query('SELECT * FROM users WHERE TRIM(username) = ?', [String(username || '').trim()]);
    const matchedUser = rows[0];

    if (!matchedUser) return res.status(404).json({ error: 'Username not found!' });
    if (!matchedUser.biometric_data) {
      return res.status(404).json({ error: 'Biometric not registered for this user! Login with password first and enable it.' });
    }

    const userCred = JSON.parse(matchedUser.biometric_data);
    const options = await generateAuthenticationOptions({
      rpID,
      allowCredentials: [{ id: userCred.id }],
      userVerification: 'required',
    });

    req.session.currentChallenge = options.challenge;
    req.session.loggingUser = username;
    res.json(options);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/biometric/login-verify', async (req, res) => {
  const username = req.session.loggingUser;
  const expectedChallenge = req.session.currentChallenge;

  if (!username) return res.status(400).json({ error: 'Session expired. Try again.' });

  try {
    const [rows] = await pool.query('SELECT * FROM users WHERE TRIM(username) = ?', [String(username).trim()]);
    const matchedUser = rows[0];

    if (!matchedUser || !matchedUser.biometric_data) {
      return res.status(400).json({ error: 'User biometric data not found' });
    }

    const userCred = JSON.parse(matchedUser.biometric_data);
    const verification = await verifyAuthenticationResponse({
      response: req.body,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: userCred.id,
        publicKey: new Uint8Array(Buffer.from(userCred.publicKey, 'base64')),
        counter: userCred.counter,
      },
    });

    if (verification.verified) {
      userCred.counter = verification.authenticationInfo.newCounter;
      await pool.query('UPDATE users SET biometric_data = ? WHERE id = ?', [JSON.stringify(userCred), matchedUser.id]);

      setUserSession(req, matchedUser);
      return res.json({ verified: true, redirectUrl: '/dashboard' });
    }
    res.status(400).json({ verified: false, error: 'Biometric verification failed' });
  } catch (error) {
    res.status(400).json({ verified: false, error: error.message });
  }
});

router.get('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

module.exports = router;