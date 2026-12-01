const express = require('express');
const mysql = require('mysql2/promise');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const router = express.Router();

const JWT_SECRET = process.env.JWT_SECRET || 'your_jwt_secret_key';

const pool = mysql.createPool({
  host: process.env.DB_HOST || process.env.MYSQLHOST || 'localhost',
  port: Number(process.env.DB_PORT || process.env.MYSQLPORT) || 3306,
  user: process.env.DB_USER || process.env.MYSQLUSER || 'root',
  password: process.env.DB_PASSWORD || process.env.MYSQLPASSWORD || '',
  database: process.env.DB_NAME || process.env.MYSQLDATABASE || 'schwep',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 0
});

(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dice_rounds (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id BIGINT UNSIGNED NOT NULL,
        selected_option ENUM('low', 'seven', 'high') NOT NULL,
        multiplier INT NOT NULL,
        stake DECIMAL(12, 2) NOT NULL,
        die1 TINYINT NOT NULL,
        die2 TINYINT NOT NULL,
        sum TINYINT NOT NULL,
        won TINYINT(1) NOT NULL DEFAULT 0,
        payout DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
        balance_after DECIMAL(12, 2) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_dice_user_created (user_id, created_at DESC)
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS transactions (
        id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id BIGINT UNSIGNED NOT NULL,
        type VARCHAR(40) NOT NULL,
        title VARCHAR(160) NOT NULL,
        amount DECIMAL(12, 2) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'success',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_tx_user_created (user_id, created_at DESC)
      )
    `);
  } catch (err) {
    console.error('Failed to ensure dice/accounting tables exist:', err);
  }
})();

const DICE_OPTIONS = {
  low: {
    label: '2-6',
    multiplier: 2,
    check: (sum) => sum >= 2 && sum <= 6
  },
  seven: {
    label: '7',
    multiplier: 3,
    check: (sum) => sum === 7
  },
  high: {
    label: '8-12',
    multiplier: 2,
    check: (sum) => sum >= 8 && sum <= 12
  }
};

function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ success: false, message: 'Authentication token required.' });
  }

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    return next();
  } catch (err) {
    return res.status(401).json({ success: false, message: 'Invalid or expired token.' });
  }
}

function getUserId(req) {
  return req.user?.id || req.user?.userId || req.user?.sub;
}

function toMoney(val) {
  const num = Number(val);
  return Number.isFinite(num) ? Number(num.toFixed(2)) : 0;
}

// Record accounting ledger entry safely without breaking the dice roll transaction
async function logAccountingEntry(conn, { userId, type, title, amount, status = 'success' }) {
  try {
    await conn.query(
      `INSERT INTO transactions (user_id, type, title, amount, status)
       VALUES (?, ?, ?, ?, ?)`,
      [userId, type, title, toMoney(amount), status]
    );
  } catch (err) {
    // Fallback if your existing transactions table uses `description` instead of `title`
    try {
      await conn.query(
        `INSERT INTO transactions (user_id, type, description, amount, status)
         VALUES (?, ?, ?, ?, ?)`,
        [userId, type, title, toMoney(amount), status]
      );
    } catch (fallbackErr) {
      console.warn('Could not write to transactions table:', fallbackErr.message);
    }
  }
}

// GET /api/game/dice/wallet
router.get('/wallet', authenticateToken, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized user.' });
    }

    const [rows] = await pool.query(
      'SELECT id, balance FROM users WHERE id = ? LIMIT 1',
      [userId]
    );

    if (!rows || rows.length === 0) {
      return res.status(404).json({ success: false, message: 'User account not found.' });
    }

    return res.json({
      success: true,
      balance: toMoney(rows[0].balance)
    });
  } catch (err) {
    console.error('Dice wallet error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load wallet balance.' });
  }
});

// GET /api/game/dice/history
router.get('/history', authenticateToken, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized user.' });
    }

    const [rows] = await pool.query(
      `SELECT sum, die1, die2, selected_option, won, payout, created_at
       FROM dice_rounds
       WHERE user_id = ?
       ORDER BY id DESC
       LIMIT 10`,
      [userId]
    );

    return res.json({
      success: true,
      history: rows.map((r) => ({ sum: Number(r.sum) })),
      rounds: rows
    });
  } catch (err) {
    console.error('Dice history error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load dice history.' });
  }
});

// POST /api/game/dice
router.post('/', authenticateToken, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const userId = getUserId(req);
    if (!userId) {
      conn.release();
      return res.status(401).json({ success: false, message: 'Unauthorized user.' });
    }

    const optionKey = String(req.body?.option || '').toLowerCase();
    const stake = toMoney(req.body?.stake);

    if (!DICE_OPTIONS[optionKey]) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Invalid option. Choose low, seven, or high.' });
    }

    if (!Number.isFinite(stake) || stake < 1 || stake > 10000) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Invalid stake amount.' });
    }

    const opt = DICE_OPTIONS[optionKey];

    await conn.beginTransaction();

    const [users] = await conn.query(
      'SELECT id, balance FROM users WHERE id = ? FOR UPDATE',
      [userId]
    );

    if (!users || users.length === 0) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const currentBalance = toMoney(users[0].balance);
    if (currentBalance < stake) {
      await conn.rollback();
      conn.release();
      return res.status(400).json({
        success: false,
        message: `Insufficient balance. Available: ${currentBalance.toFixed(2)} GHS.`
      });
    }

    const die1 = crypto.randomInt(1, 7);
    const die2 = crypto.randomInt(1, 7);
    const sum = die1 + die2;
    const won = opt.check(sum);
    const payout = won ? toMoney(stake * opt.multiplier) : 0;
    const updatedBalance = toMoney(currentBalance - stake + payout);

    await conn.query(
      'UPDATE users SET balance = ? WHERE id = ?',
      [updatedBalance, userId]
    );

    // Record stake debit in accounting ledger
    await logAccountingEntry(conn, {
      userId,
      type: 'debit',
      title: `Dice Roll (${opt.label})`,
      amount: -stake,
      status: 'success'
    });

    // Record payout credit in accounting ledger when won
    if (won && payout > 0) {
      await logAccountingEntry(conn, {
        userId,
        type: 'credit',
        title: `Dice Win (${die1}+${die2}=${sum} on ${opt.label})`,
        amount: payout,
        status: 'success'
      });
    }

    await conn.query(
      `INSERT INTO dice_rounds
        (user_id, selected_option, multiplier, stake, die1, die2, sum, won, payout, balance_after)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, optionKey, opt.multiplier, stake, die1, die2, sum, won ? 1 : 0, payout, updatedBalance]
    );

    await conn.commit();
    conn.release();

    return res.json({
      success: true,
      option: optionKey,
      multiplier: opt.multiplier,
      stake,
      die1,
      die2,
      sum,
      won,
      payout,
      balance: updatedBalance
    });
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {}
    conn.release();
    console.error('Dice roll error:', err);
    return res.status(500).json({ success: false, message: 'Server error while processing dice roll.' });
  }
});

module.exports = router;