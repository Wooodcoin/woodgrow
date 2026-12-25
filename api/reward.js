import admin from 'firebase-admin';

// Ініціалізуємо Firebase Admin SDK, якщо він ще не ініціалізований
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

const MAX_AD_VIEWS = 9;
const COOLDOWN_MS = 30 * 1000; // 30 секунд
const SERVICE3_FIXED_REWARD = 0.0001;
const PROGRESSIVE_AD_REWARDS = [
    0.0001,
    0.0001,
    0.0002,
    0.0002,
    0.0003,
    0.0003,
    0.0004,
    0.0004,
    0.0005
];

function getAdRewardForViewIndex(serviceKey, viewIndex) {
    if (serviceKey === 'support') return 0.0000;
    if (serviceKey === 'service3') return SERVICE3_FIXED_REWARD;
    const safeIndex = Math.max(0, Math.min(PROGRESSIVE_AD_REWARDS.length - 1, viewIndex));
    return PROGRESSIVE_AD_REWARDS[safeIndex];
}

export default async function handler(req, res) {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    const { userId, serviceKey, initData } = req.body;
    if (!userId || !serviceKey || !initData) {
        return res.status(400).json({ error: 'Missing parameters' });
    }

    const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
    if (!BOT_TOKEN) return res.status(500).json({ error: 'Server configuration missing' });

    // 1. Валідація Telegram InitData
    try {
        const urlParams = new URLSearchParams(initData);
        const hash = urlParams.get('hash');
        urlParams.delete('hash');

        const dataCheckString = Array.from(urlParams.entries())
            .map(([k, v]) => `${k}=${v}`)
            .sort()
            .join('\n');

        const encoder = new TextEncoder();
        const secretKeyMaterial = await crypto.subtle.importKey(
            "raw",
            encoder.encode("WebAppData"),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"]
        );
        const secretKeyBuffer = await crypto.subtle.sign("HMAC", secretKeyMaterial, encoder.encode(BOT_TOKEN));

        const checkKeyMaterial = await crypto.subtle.importKey(
            "raw",
            secretKeyBuffer,
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"]
        );
        const signatureBuffer = await crypto.subtle.sign("HMAC", checkKeyMaterial, encoder.encode(dataCheckString));

        const calculatedHash = Array.from(new Uint8Array(signatureBuffer))
            .map(b => b.toString(16).padStart(2, '0'))
            .join('');

        if (!hash || calculatedHash !== hash) {
            return res.status(403).json({ error: 'Auth failed' });
        }
    } catch (err) {
        return res.status(500).json({ error: 'Telegram validation error' });
    }

    const allowedServices = ['service1', 'service2', 'service3', 'support'];
    if (!allowedServices.includes(serviceKey)) {
        return res.status(400).json({ error: 'Invalid service' });
    }

    try {
        const now = Date.now();
        const todayStr = new Date().toISOString().split('T')[0]; // Поточна дата (РРРР-ММ-ДД)

        // 2. Отримання даних користувача
        const userRef = db.ref(`users/${userId}`);
        const userSnapshot = await userRef.once('value');
        const user = userSnapshot.val();

        if (!user) return res.status(404).json({ error: 'User not found' });

        const currentBalance = parseFloat(user.balance) || 0;
        const referredBy = user.referred_by || null;
        let viewCounts = {
            service1: 0,
            service2: 0,
            service3: 0,
            support: 0,
            ...(user.viewCounts || {})
        };
        let lastAdDate = user.last_ad_date || '';

        // Якщо настав новий календарний день — повністю скидаємо лічильники
        if (lastAdDate !== todayStr) {
            viewCounts = { service1: 0, service2: 0, service3: 0, support: 0 };
            lastAdDate = todayStr;
            await db.ref(`users/${userId}/last_clicks`).remove();
        } else {
            const lastClickRef = db.ref(`users/${userId}/last_clicks/${serviceKey}`);
            const lastClickSnapshot = await lastClickRef.once('value');
            const lastClickTime = lastClickSnapshot.val();

            if (lastClickTime && (now - lastClickTime < COOLDOWN_MS)) {
                const timeLeft = Math.ceil((COOLDOWN_MS - (now - lastClickTime)) / 1000);
                return res.status(429).json({ error: `Зачекайте ще ${timeLeft} сек!` });
            }
        }

        const currentViews = parseInt(viewCounts[serviceKey]) || 0;

        // Якщо денний ліміт досягнуто — повертаємо актуальні лічильники без нарахування
        if (serviceKey !== 'support' && currentViews >= MAX_AD_VIEWS) {
            return res.status(200).json({
                success: true,
                rewardAmount: 0,
                newBalance: currentBalance,
                viewCounts: viewCounts,
                message: 'Limit already reached'
            });
        }

        // 3. Розрахунок нагороди та оновлення часу кліку
        const reward = getAdRewardForViewIndex(serviceKey, currentViews);
        await db.ref(`users/${userId}/last_clicks/${serviceKey}`).set(now);

        const newBalance = Number((currentBalance + reward).toFixed(8));
        const newViews = currentViews + 1;
        viewCounts[serviceKey] = newViews;

        await userRef.update({
            balance: newBalance,
            last_ad_date: todayStr,
            viewCounts: viewCounts
        });

        // 4. Реферальний бонус (+10% USDT)
        if (referredBy && reward > 0) {
            const referrerRef = db.ref(`users/${referredBy}`);
            const referrerSnapshot = await referrerRef.once('value');
            const referrerData = referrerSnapshot.val();

            if (referrerData) {
                const refBonus = reward * 0.10;
                const newRefBalance = Number(((parseFloat(referrerData.balance) || 0) + refBonus).toFixed(8));
                const newRefBonusTotal = Number(((parseFloat(referrerData.ref_bonus) || 0) + refBonus).toFixed(8));

                await referrerRef.update({
                    balance: newRefBalance,
                    ref_bonus: newRefBonusTotal
                });
            }
        }

        return res.status(200).json({
            success: true,
            rewardAmount: reward,
            newBalance: newBalance,
            viewCounts: viewCounts
        });
    } catch (e) {
        console.error("Database error:", e);
        return res.status(500).json({ error: 'Database error' });
    }
}
