import admin from 'firebase-admin';

if (!admin.apps.length) {
    try {
        const base64Key = process.env.FIREBASE_SERVICE_ACCOUNT;
        if (!base64Key) {
            console.error('КРИТИЧНА ПОМИЛКА: Змінна FIREBASE_SERVICE_ACCOUNT порожня у Vercel!');
        } else {
            const decodedJson = Buffer.from(base64Key, 'base64').toString('utf-8');
            const serviceAccount = JSON.parse(decodedJson);

            admin.initializeApp({
                credential: admin.credential.cert(serviceAccount),
                databaseURL: "https://woodgrowbot-default-rtdb.europe-west1.firebasedatabase.app"
            });
        }
    } catch (error) {
        console.error('Firebase admin initialization error:', error);
    }
}

const db = admin.database();

const TASKS_PER_BONUS = 50;
const BONUS_REWARD = 0.001;

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const { userId, initData } = req.body;
    if (!userId || !initData) return res.status(400).json({ error: 'Missing parameters' });

    const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
    if (!BOT_TOKEN) return res.status(500).json({ error: 'Server configuration missing' });

    // 1. Валідація Telegram InitData
    try {
        const urlParams = new URLSearchParams(initData);
        const hash = urlParams.get('hash');
        urlParams.delete('hash');
        const dataCheckString = Array.from(urlParams.entries()).map(([k, v]) => `${k}=${v}`).sort().join('\n');
        const encoder = new TextEncoder();
        const secretKeyMaterial = await crypto.subtle.importKey("raw", encoder.encode("WebAppData"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const secretKeyBuffer = await crypto.subtle.sign("HMAC", secretKeyMaterial, encoder.encode(BOT_TOKEN));
        const checkKeyMaterial = await crypto.subtle.importKey("raw", secretKeyBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
        const signatureBuffer = await crypto.subtle.sign("HMAC", checkKeyMaterial, encoder.encode(dataCheckString));
        const calculatedHash = Array.from(new Uint8Array(signatureBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');
        if (calculatedHash !== hash) return res.status(403).json({ error: 'Auth failed' });
    } catch (err) {
        return res.status(500).json({ error: 'Telegram validation error' });
    }

    try {
        const userRef = db.ref(`users/${userId}`);
        const userSnapshot = await userRef.once('value');
        const user = userSnapshot.val();

        if (!user) return res.status(404).json({ error: 'User not found' });

        // 2. Підрахунок виконаних завдань та доступних бонусів (кожні 50 завдань)
        const storedCount = parseInt(user.tasks_completed_count) || 0;
        const legacyCompletedCount = user.completed_tasks && typeof user.completed_tasks === 'object'
            ? Object.keys(user.completed_tasks).length
            : 0;
        const completedTasks = Math.max(storedCount, legacyCompletedCount);

        const availableClaims = Math.floor(completedTasks / TASKS_PER_BONUS);
        const claimedCount = parseInt(user.task_bonus_claims) || 0;

        if (availableClaims <= claimedCount) {
            const nextMilestone = (claimedCount + 1) * TASKS_PER_BONUS;
            return res.status(400).json({
                error: `Потрібно виконати ${nextMilestone} завдань (зараз виконано: ${completedTasks}).`
            });
        }

        // 3. Нарахування фіксованої нагороди 0.001 USDT та оновлення лічильника забраних бонусів
        const currentBalance = parseFloat(user.balance) || 0;
        const newBalance = currentBalance + BONUS_REWARD;
        const newClaimedCount = claimedCount + 1;

        await userRef.update({
            balance: newBalance,
            tasks_completed_count: completedTasks,
            task_bonus_claims: newClaimedCount
        });

        // 4. Реферальний бонус (+10% від нагороди)
        const referredBy = user.referred_by || null;
        if (referredBy) {
            const referrerRef = db.ref(`users/${referredBy}`);
            const referrerSnapshot = await referrerRef.once('value');
            const referrerData = referrerSnapshot.val();

            if (referrerData) {
                const refBonus = BONUS_REWARD * 0.10;
                const newRefBalance = (parseFloat(referrerData.balance) || 0) + refBonus;
                const newRefBonusTotal = (parseFloat(referrerData.ref_bonus) || 0) + refBonus;

                await referrerRef.update({
                    balance: newRefBalance,
                    ref_bonus: newRefBonusTotal
                });
            }
        }

        const nextMilestone = (newClaimedCount + 1) * TASKS_PER_BONUS;
        const bonusAvailable = Math.floor(completedTasks / TASKS_PER_BONUS) > newClaimedCount;

        return res.status(200).json({
            success: true,
            winAmount: BONUS_REWARD,
            newBalance: newBalance,
            tasks_completed_count: completedTasks,
            task_bonus_claims: newClaimedCount,
            task_bonus_available: bonusAvailable,
            next_milestone: nextMilestone
        });

    } catch (e) {
        console.error("Task bonus DB error:", e);
        return res.status(500).json({ error: 'Database error' });
    }
}
