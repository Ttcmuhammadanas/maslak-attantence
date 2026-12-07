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

const rpID = (process.env.RP_ID || 'localhost').trim();
const origin = (process.env.ORIGIN || `http://${rpID}:3000`).trim();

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
    const displayName = req.session.user.name || username;
    const options = await generateRegistrationOptions({
      rpName: 'Attendance System',
      rpID,
      userName: username,
      userDisplayName: displayName,
      attestationType: 'none',
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        residentKey: 'required',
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

  if (!expectedChallenge) {
    return res.status(400).json({ verified: false, error: 'Registration session expired. Please try again.' });
  }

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
      req.session.currentChallenge = null;

      if (result.affectedRows > 0) return res.json({ verified: true });
      return res.status(404).json({ verified: false, error: 'User not found' });
    }
    res.status(400).json({ verified: false, error: 'Verification failed' });
  } catch (error) {
    res.status(400).json({ verified: false, error: error.message });
  }
});

// Username ഇല്ലാതെ തന്നെ ലോഗിൻ ഓപ്ഷനുകൾ നൽകുന്നു
router.post('/biometric/login-options', async (req, res) => {
  try {
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
    });

    req.session.currentChallenge = options.challenge;
    res.json(options);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ഫോണിൽ നിന്ന് വരുന്ന Credential ID വെച്ച് യൂസറെ കണ്ടെത്തി ലോഗിൻ ചെയ്യുന്നു
router.post('/biometric/login-verify', async (req, res) => {
  const expectedChallenge = req.session.currentChallenge;
  const credentialId = req.body?.id;

  if (!expectedChallenge) return res.status(400).json({ error: 'Session expired. Try again.' });
  if (!credentialId) return res.status(400).json({ error: 'Invalid biometric response.' });

  try {
    // ഈ Credential ID ഉള്ള യൂസറെ TiDB-യിൽ തിരയുന്നു
    const [rows] = await pool.query(
      'SELECT * FROM users WHERE biometric_data LIKE ?',
      [`%"id":"${credentialId}"%`]
    );

    const matchedUser = rows.find(r => {
      try {
        const parsed = JSON.parse(r.biometric_data);
        return parsed.id === credentialId;
      } catch (e) {
        return false;
      }
    });

    if (!matchedUser || !matchedUser.biometric_data) {
      return res.status(404).json({ error: 'Fingerprint not registered! Please login with password first and enable Biometric.' });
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

      req.session.currentChallenge = null;
      setUserSession(req, matchedUser);
      return res.json({ verified: true, redirectUrl: '/dashboard' });
    }
    res.status(400).json({ verified: false, error: 'Biometric verification failed' });
  } catch (error) {
    res.status(400).json({ verified: false, error: error.message });
  }
});

// Cookie-session logout
router.get('/logout', (req, res) => {
  req.session = null;
  res.redirect('/login');
});

module.exports = router;