const WIN_PROBABILITY = 0.30;
const PAYOUT_MULTIPLIER = 2;

const SUITS = {
  red: ['♥', '♦'],
  black: ['♠', '♣']
};

const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

function getEffectiveUserId(req) {
  return req.user?.id || req.user?.user_id || req.user?.userId || null;
}

async function ensureRedBlackTables(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS red_black_plays (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      choice VARCHAR(10) NOT NULL,
      outcome_color VARCHAR(10) NOT NULL,
      card_rank VARCHAR(4) NOT NULL,
      card_suit VARCHAR(4) NOT NULL,
      stake DECIMAL(12, 2) NOT NULL,
      payout DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
      won TINYINT(1) NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_rb_user_id (user_id)
    )
  `).catch((err) => {
    console.warn('Could not verify red_black_plays table automatically:', err.message);
  });
}

// GET /api/game/red-black/wallet
const getRedBlackWallet = async (req, res, db) => {
  const userId = getEffectiveUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized: User ID missing from token.' });
  }

  try {
    const [users] = await db.query(
      `SELECT id, user_id, balance FROM users WHERE user_id = ? OR id = ? LIMIT 1`,
      [userId, userId]
    );

    if (users.length === 0) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const balance = Number(parseFloat(users[0].balance || 0).toFixed(2));
    return res.json({ success: true, balance });
  } catch (error) {
    console.error('Red Black wallet error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load wallet balance.' });
  }
};

// POST /api/game/red-black
const playRedBlack = async (req, res, db) => {
  const userId = getEffectiveUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized: User ID missing from token.' });
  }

  const rawChoice = typeof req.body?.choice === 'string' ? req.body.choice.trim().toLowerCase() : '';
  const stake = Number(req.body?.stake);

  if (rawChoice !== 'red' && rawChoice !== 'black') {
    return res.status(400).json({ success: false, message: 'Choose either red or black.' });
  }

  if (!Number.isFinite(stake) || stake < 0.2) {
    return res.status(400).json({ success: false, message: 'Minimum stake is GHS 0.20.' });
  }

  const stakeAmount = Number(stake.toFixed(2));
  const connection = await db.getConnection();

  try {
    await connection.beginTransaction();

    // Lock user balance row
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
    const currentBalance = Number(parseFloat(dbUser.balance || 0).toFixed(2));

    if (stakeAmount > currentBalance) {
      await connection.rollback();
      return res.status(400).json({ success: false, message: 'Stake exceeds wallet balance.' });
    }

    // Server-side 30% win chance
    const otherColor = rawChoice === 'red' ? 'black' : 'red';
    const outcomeColor = Math.random() < WIN_PROBABILITY ? rawChoice : otherColor;
    const suitList = SUITS[outcomeColor];
    const suit = suitList[Math.floor(Math.random() * suitList.length)];
    const rank = RANKS[Math.floor(Math.random() * RANKS.length)];

    const won = outcomeColor === rawChoice ? 1 : 0;
    const payoutAmount = won ? Number((stakeAmount * PAYOUT_MULTIPLIER).toFixed(2)) : 0;
    const netDelta = Number((payoutAmount - stakeAmount).toFixed(2));

    // Apply net balance change (deduct stake, and credit 2x payout on win)
    await connection.execute(
      `UPDATE users SET balance = balance + ? WHERE user_id = ? OR id = ?`,
      [netDelta, resolvedUserId, dbUser.id]
    );

    // Record game round
    await connection.execute(
      `INSERT INTO red_black_plays (user_id, choice, outcome_color, card_rank, card_suit, stake, payout, won)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [resolvedUserId, rawChoice, outcomeColor, rank, suit, stakeAmount, payoutAmount, won]
    );

    // Log wallet transaction
    if (won) {
      await connection.execute(
        `INSERT INTO transactions (user_id, title, type, amount, status, created_at)
         VALUES (?, ?, 'RED_BLACK_WIN', ?, 'success', NOW())`,
        [resolvedUserId, `Red Black Win (${outcomeColor.toUpperCase()} ${rank}${suit})`, payoutAmount]
      ).catch(() => {});
    } else {
      await connection.execute(
        `INSERT INTO transactions (user_id, title, type, amount, status, created_at)
         VALUES (?, ?, 'RED_BLACK_BET', ?, 'success', NOW())`,
        [resolvedUserId, `Red Black Stake (${rawChoice.toUpperCase()})`, -stakeAmount]
      ).catch(() => {});
    }

    const [updatedRows] = await connection.execute(
      `SELECT balance FROM users WHERE user_id = ? OR id = ? LIMIT 1`,
      [resolvedUserId, dbUser.id]
    );
    const updatedBalance = Number(parseFloat(updatedRows[0]?.balance || 0).toFixed(2));

    await connection.commit();

    return res.json({
      success: true,
      won: Boolean(won),
      choice: rawChoice,
      outcomeColor,
      rank,
      suit,
      stake: stakeAmount,
      payout: payoutAmount,
      balance: updatedBalance
    });
  } catch (error) {
    await connection.rollback();
    console.error('Red Black play error:', error);
    return res.status(500).json({ success: false, message: 'Failed to process Red Black round.' });
  } finally {
    connection.release();
  }
};

// GET /api/game/red-black/history
const getRedBlackHistory = async (req, res, db) => {
  const userId = getEffectiveUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, message: 'Unauthorized: User ID missing from token.' });
  }

  try {
    const [rows] = await db.query(
      `SELECT id, choice, outcome_color, card_rank, card_suit, stake, payout, won, created_at
       FROM red_black_plays
       WHERE user_id = ?
       ORDER BY id DESC
       LIMIT 15`,
      [userId]
    );

    return res.json({ success: true, history: rows });
  } catch (error) {
    console.error('Red Black history error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load Red Black history.' });
  }
};

function mountRedBlackRoutes(app, db, verifyToken) {
  ensureRedBlackTables(db);
  app.get('/api/game/red-black/wallet', verifyToken, (req, res) => getRedBlackWallet(req, res, db));
  app.post('/api/game/red-black', verifyToken, (req, res) => playRedBlack(req, res, db));
  app.get('/api/game/red-black/history', verifyToken, (req, res) => getRedBlackHistory(req, res, db));
}

module.exports = { mountRedBlackRoutes, getRedBlackWallet, playRedBlack, getRedBlackHistory };

const baseUrl = typeof API_BASE_URL !== 'undefined' ? API_BASE_URL : '';
const profileEndpoints = [
  `${baseUrl}/api/game/red-black/wallet`,
  `${baseUrl}/api/user/profile`,
  `${baseUrl}/api/auth/me`,
  `${baseUrl}/api/wallet`
];