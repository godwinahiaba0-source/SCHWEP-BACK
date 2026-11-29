const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

// Helper function to generate a random 6-digit referral code (e.g., 849201)
function generateReferralCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

// Register a new user and assign a unique referral code & Level 0 Free Trial Device
const register = async (req, res, db) => {
  const { phone, password, referralCode } = req.body;
  if (!phone || !password) {
    return res.status(400).json({ success: false, message: 'Phone and password are required' });
  }

  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    // 1. Check total user count to see if this is the very first account
    const [countResult] = await connection.execute(`SELECT COUNT(*) AS total FROM users`);
    const userCount = Number(countResult[0]?.total || 0);

    // 2. Check if user already exists
    const [existingUser] = await connection.execute(
      `SELECT id, user_id FROM users WHERE phone = ?`,
      [phone]
    );
    if (existingUser.length > 0) {
      throw new Error('Phone number already registered');
    }

    // 3. Resolve Referrer ID (Bypassed if this is the first user in an empty database)
    let referrerId = null;
    if (userCount > 0) {
      if (!referralCode) {
        throw new Error('Invitation code is required');
      }
      const [referrerRows] = await connection.execute(
        `SELECT COALESCE(user_id, id) AS resolved_id FROM users WHERE referral_code = ?`,
        [referralCode]
      );
      if (referrerRows.length === 0) {
        throw new Error('Invalid referral code');
      }
      referrerId = referrerRows[0].resolved_id;
    }

    // 4. Generate a unique 6-digit referral code for the new user
    let newReferralCode;
    let isUnique = false;
    while (!isUnique) {
      newReferralCode = generateReferralCode();
      const [codeCheck] = await connection.execute(
        `SELECT id FROM users WHERE referral_code = ?`,
        [newReferralCode]
      );
      if (codeCheck.length === 0) {
        isUnique = true;
      }
    }

    // 5. Hash the password
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    // 6. Insert the new user and ensure user_id matches the primary key id
    const [result] = await connection.execute(
      `INSERT INTO users (phone, password_hash, balance, vip_level, referral_code, invited_by) VALUES (?, ?, 0.00, 0, ?, ?)`,
      [phone, passwordHash, newReferralCode, referrerId]
    );
    const newUserId = result.insertId;

    await connection.execute(
      `UPDATE users SET user_id = ? WHERE id = ? AND (user_id IS NULL OR user_id = 0)`,
      [newUserId, newUserId]
    );

    // ==========================================
    // 7. ASSIGN LEVEL 0 FREE TRIAL (24 HOURS)
    // ==========================================
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await connection.execute(
      `INSERT INTO user_devices (user_id, device_id, purchase_price, hourly_yield, status, payout_count, expires_at)
       VALUES (?, 0, 0.00, 0.25, 'ACTIVE', 0, ?)`,
      [newUserId, expiresAt]
    );

    // ==========================================
    // 8. HANDLE MULTI-LEVEL REFERRAL NETWORK
    // ==========================================
    if (referrerId) {
      // Level 1: Direct upline
      await connection.execute(
        `INSERT INTO team_referrals (ancestor_user_id, descendant_user_id, level) VALUES (?, ?, 1)`,
        [referrerId, newUserId]
      );

      // Level 2: Find Level 1's upline
      const [level1Rows] = await connection.execute(
        `SELECT ancestor_user_id FROM team_referrals WHERE descendant_user_id = ? AND level = 1`,
        [referrerId]
      );
      if (level1Rows.length > 0) {
        const level2Ancestor = level1Rows[0].ancestor_user_id;
        await connection.execute(
          `INSERT INTO team_referrals (ancestor_user_id, descendant_user_id, level) VALUES (?, ?, 2)`,
          [level2Ancestor, newUserId]
        );

        // Level 3: Find Level 2's upline
        const [level2Rows] = await connection.execute(
          `SELECT ancestor_user_id FROM team_referrals WHERE descendant_user_id = ? AND level = 1`,
          [level2Ancestor]
        );
        if (level2Rows.length > 0) {
          const level3Ancestor = level2Rows[0].ancestor_user_id;
          await connection.execute(
            `INSERT INTO team_referrals (ancestor_user_id, descendant_user_id, level) VALUES (?, ?, 3)`,
            [level3Ancestor, newUserId]
          );
        }
      }
    }

    await connection.commit();
    res.status(201).json({
      success: true,
      message: 'Account created successfully',
      userId: newUserId,
      referralCode: newReferralCode
    });
  } catch (error) {
    await connection.rollback();
    console.error('Registration error:', error.message);
    res.status(400).json({ success: false, message: error.message || 'Server error' });
  } finally {
    connection.release();
  }
};

// Login user with soft-deletion block check
const login = async (req, res, db, JWT_SECRET) => {
  const { phone, password } = req.body;
  try {
    const [users] = await db.query('SELECT * FROM users WHERE phone = ?', [phone]);
    if (users.length === 0) {
      return res.status(400).json({ success: false, message: 'Invalid phone or password' });
    }

    const user = users[0];

    // Block login if account has been soft-deleted
    if (user.is_deleted === 1) {
      return res.status(403).json({ success: false, message: 'User does not exist.' });
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(400).json({ success: false, message: 'Invalid phone or password' });
    }

    const effectiveUserId = user.user_id || user.id;
    if (!user.user_id && user.id) {
      await db.query('UPDATE users SET user_id = ? WHERE id = ?', [user.id, user.id]).catch(() => {});
    }

    const token = jwt.sign(
      { id: effectiveUserId, user_id: effectiveUserId, phone: user.phone },
      JWT_SECRET,
      { expiresIn: '1h' }
    );
    res.json({ success: true, token, referralCode: user.referral_code });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// Dedicated Admin Login (Authenticates against the admins table for GeniusAdmin)
const adminLogin = async (req, res, db, JWT_SECRET) => {
  const { username, password } = req.body;
  try {
    const cleanUsername = typeof username === 'string' ? username.trim() : '';
    const [admins] = await db.query('SELECT * FROM admins WHERE username = ?', [cleanUsername]);
    if (admins.length === 0) {
      return res.status(400).json({ success: false, message: 'Admin user not found' });
    }

    const admin = admins[0];
    const isMatch = await bcrypt.compare(password, admin.password);
    if (!isMatch) {
      return res.status(400).json({ success: false, message: 'Password mismatch' });
    }

    const token = jwt.sign(
      { id: admin.id, username: admin.username, role: admin.role || 'admin' },
      JWT_SECRET,
      { expiresIn: '1d' }
    );
    res.json({ success: true, token });
  } catch (err) {
    console.error('Admin login error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

module.exports = { register, login, adminLogin };