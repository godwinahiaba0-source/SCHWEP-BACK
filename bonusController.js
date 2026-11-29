function getEffectiveUserId(req) {
  return req.user?.id || req.user?.user_id || req.user?.userId || null;
}

function isAdminRequest(req) {
  const role = String(req.user?.role || req.user?.account_type || '').toLowerCase();
  return Boolean(req.user?.isAdmin || req.user?.is_admin || role === 'admin' || role === 'superadmin');
}

function toMysqlDateTime(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

async function ensureBonusTables(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS bonus_codes (
      id INT AUTO_INCREMENT PRIMARY KEY,
      code VARCHAR(64) NOT NULL UNIQUE,
      amount DECIMAL(12, 2) NOT NULL,
      max_claims INT NOT NULL DEFAULT 100,
      claimed_count INT NOT NULL DEFAULT 0,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      expires_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).catch((err) => {
    console.warn('Could not verify bonus_codes table automatically:', err.message);
  });

  await db.query(`
    CREATE TABLE IF NOT EXISTS bonus_claims (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      code_id INT NULL,
      code VARCHAR(64) NOT NULL,
      amount DECIMAL(12, 2) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_user_bonus_code (user_id, code)
    )
  `).catch((err) => {
    console.warn('Could not verify bonus_claims table automatically:', err.message);
  });
}

// GET /api/bonus/list (Admin list of created bonus codes)
const listBonusCodes = async (req, res, db) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ success: false, message: 'Forbidden: Admin access required.' });
  }

  try {
    const [rows] = await db.query(
      `SELECT id, code, amount, max_claims, claimed_count, is_active, expires_at, created_at
       FROM bonus_codes
       ORDER BY id DESC
       LIMIT 50`
    );
    return res.json({ success: true, codes: rows });
  } catch (error) {
    console.error('List bonus codes error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load bonus codes.' });
  }
};

// POST /api/bonus/toggle (Admin pause/activate a bonus code)
const toggleBonusCode = async (req, res, db) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ success: false, message: 'Forbidden: Admin access required.' });
  }

  const id = Number(req.body?.id);
  const isActive = req.body?.isActive ? 1 : 0;

  if (!id) {
    return res.status(400).json({ success: false, message: 'Bonus code ID is required.' });
  }

  try {
    await db.execute(
      `UPDATE bonus_codes SET is_active = ? WHERE id = ?`,
      [isActive, id]
    );
    return res.json({
      success: true,
      message: isActive ? 'Bonus code activated.' : 'Bonus code paused.'
    });
  } catch (error) {
    console.error('Toggle bonus code error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update bonus code.' });
  }
};

// POST /api/bonus/claim
const claimBonus = async (req, res, db) => {
  const userId = getEffectiveUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized: User ID missing from token' });
  }

  const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
  if (!rawCode) {
    return res.status(400).json({ success: false, message: 'Please enter a valid bonus code.' });
  }

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    // Lock bonus code row
    const [codes] = await connection.execute(
      `SELECT id, code, amount, max_claims, claimed_count, is_active, expires_at
       FROM bonus_codes
       WHERE UPPER(code) = ?
       LIMIT 1 FOR UPDATE`,
      [rawCode]
    );

    if (codes.length === 0) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'Invalid bonus code.' });
    }

    const bonus = codes[0];
    const rewardAmount = Number(parseFloat(bonus.amount || 0).toFixed(2));

    if (!bonus.is_active || rewardAmount <= 0) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: 'This bonus code is inactive.' });
    }

    if (bonus.expires_at && new Date(bonus.expires_at) <= new Date()) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: 'This bonus code has expired.' });
    }

    if (Number(bonus.max_claims) > 0 && Number(bonus.claimed_count) >= Number(bonus.max_claims)) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: 'This bonus code has reached its claim limit.' });
    }

    // Lock user row
    const [users] = await connection.execute(
      `SELECT id, user_id, balance FROM users WHERE user_id = ? OR id = ? LIMIT 1 FOR UPDATE`,
      [userId, userId]
    );

    if (users.length === 0) {
      await connection.rollback();
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const dbUser = users[0];
    const resolvedUserId = dbUser.user_id || dbUser.id;

    // Prevent duplicate claim by the same user
    const [existingClaims] = await connection.execute(
      `SELECT id FROM bonus_claims WHERE user_id = ? AND UPPER(code) = ? LIMIT 1`,
      [resolvedUserId, rawCode]
    );

    if (existingClaims.length > 0) {
      await connection.rollback();
      return res.status(409).json({ success: false, message: 'You have already claimed this bonus code.' });
    }

    // Record claim
    await connection.execute(
      `INSERT INTO bonus_claims (user_id, code_id, code, amount)
       VALUES (?, ?, ?, ?)`,
      [resolvedUserId, bonus.id, bonus.code, rewardAmount]
    );

    // Increment claimed count
    await connection.execute(
      `UPDATE bonus_codes SET claimed_count = claimed_count + 1 WHERE id = ?`,
      [bonus.id]
    );

    // Credit user balance
    await connection.execute(
      `UPDATE users SET balance = balance + ? WHERE user_id = ? OR id = ?`,
      [rewardAmount, resolvedUserId, dbUser.id]
    );

    // Log transaction
    await connection.execute(
      `INSERT INTO transactions (user_id, title, type, amount, status, created_at)
       VALUES (?, ?, 'BONUS_CODE', ?, 'success', NOW())`,
      [resolvedUserId, `Bonus Code (${bonus.code})`, rewardAmount]
    ).catch(() => {});

    const [updatedRows] = await connection.execute(
      `SELECT balance FROM users WHERE user_id = ? OR id = ? LIMIT 1`,
      [resolvedUserId, dbUser.id]
    );
    const updatedBalance = parseFloat(updatedRows[0]?.balance || 0);

    await connection.commit();

    return res.json({
      success: true,
      code: bonus.code,
      amount: rewardAmount,
      rewardAmount,
      balance: updatedBalance
    });
  } catch (error) {
    await connection.rollback();
    if (error?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'You have already claimed this bonus code.' });
    }
    console.error('Bonus claim error:', error);
    return res.status(500).json({ success: false, message: 'Failed to process bonus code claim on server.' });
  } finally {
    connection.release();
  }
};

// GET /api/bonus/history
const getBonusHistory = async (req, res, db) => {
  const userId = getEffectiveUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized: User ID missing from token' });
  }

  try {
    const [rows] = await db.query(
      `SELECT id, code, amount, created_at
       FROM bonus_claims
       WHERE user_id = ?
       ORDER BY id DESC
       LIMIT 10`,
      [userId]
    );

    return res.json({ success: true, history: rows });
  } catch (error) {
    console.error('Bonus history error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load bonus claim history.' });
  }
};

// POST /api/bonus/create (Admin helper to create new promo/gift codes)
const createBonusCode = async (req, res, db) => {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ success: false, message: 'Forbidden: Admin access required.' });
  }

  const code = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
  const amount = Number(req.body?.amount);
  const maxClaims = req.body?.maxClaims !== undefined ? Number(req.body.maxClaims) : 100;
  const formattedExpiresAt = toMysqlDateTime(req.body?.expiresAt);

  if (!code || Number.isNaN(amount) || amount <= 0) {
    return res.status(400).json({ success: false, message: 'Provide a valid code and positive GHS amount.' });
  }

  try {
    await db.execute(
      `INSERT INTO bonus_codes (code, amount, max_claims, expires_at)
       VALUES (?, ?, ?, ?)`,
      [code, amount.toFixed(2), Number.isNaN(maxClaims) ? 100 : maxClaims, formattedExpiresAt]
    );

    return res.status(201).json({
      success: true,
      message: `Bonus code ${code} created for ${amount.toFixed(2)} GHS.`,
      bonusCode: {
        code,
        amount: Number(amount.toFixed(2)),
        maxClaims,
        expiresAt: formattedExpiresAt
      }
    });
  } catch (error) {
    if (error?.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ success: false, message: 'That bonus code already exists.' });
    }
    console.error('Create bonus code error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create bonus code.' });
  }
};

function mountBonusRoutes(app, db, verifyToken) {
  ensureBonusTables(db);
  app.post('/api/bonus/claim', verifyToken, (req, res) => claimBonus(req, res, db));
  app.get('/api/bonus/history', verifyToken, (req, res) => getBonusHistory(req, res, db));
  app.post('/api/bonus/create', verifyToken, (req, res) => createBonusCode(req, res, db));
}

module.exports = { mountBonusRoutes, claimBonus, getBonusHistory, createBonusCode, listBonusCodes, toggleBonusCode };