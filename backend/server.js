/**
 * Kassab Project - Node.js Backend Server (للاستضافة على Render)
 */
const express = require('express');
const bodyParser = require('body-parser');
const admin = require('firebase-admin');
const TelegramBot = require('node-telegram-bot-api');

// ----------------------------------------------------
// 1. الإعدادات والتهيئة (تسحب من متغيرات بيئة Render)
// ----------------------------------------------------

// 🚨 يجب أن تكون متغيرات البيئة مضبوطة في إعدادات Render
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
const BOT_TOKEN = process.env.TELEGRAM_TOKEN;
const ADMIN_TELEGRAM_ID = process.env.ADMIN_TELEGRAM_ID; // 🚨 (استبدل بمعرفك)
const PORT = process.env.PORT || 3000;

// تهيئة Firebase Admin SDK
admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
});
const db = admin.firestore();

// تهيئة بوت التلجرام
const BOT = new TelegramBot(BOT_TOKEN, { polling: false }); 

// ثوابت مالية
const AD_COST_FROM_ADVERTISER = 25; 
const USER_PERCENTAGE = 0.8; 
const MAX_ADS_PER_DAY = 10;
const HOLD_DAYS = 15; 

const app = express();
app.use(bodyParser.json());

// ----------------------------------------------------
// 2. نقطة نهاية مشاهدة الإعلان والدفع الآمن (/api/watch-ad)
// ----------------------------------------------------
app.post('/api/watch-ad', async (req, res) => {
    const { userId, userToken } = req.body; 

    if (!userId || !userToken) {
        return res.status(401).json({ success: false, message: 'بيانات مصادقة مفقودة.' });
    }

    try {
        // التحقق الأمني: التأكد أن التوكين صحيح ومنتهٍ صلاحيته
        const decodedToken = await admin.auth().verifyIdToken(userToken);
        if (decodedToken.uid !== userId) {
             return res.status(403).json({ success: false, message: 'مصادقة غير صحيحة.' });
        }

        const paymentToUser = AD_COST_FROM_ADVERTISER * USER_PERCENTAGE;
        const siteProfit = AD_COST_FROM_ADVERTISER * (1 - USER_PERCENTAGE);

        await db.runTransaction(async (transaction) => {
            const userRef = db.collection('users').doc(userId);
            const userDoc = await transaction.get(userRef);

            if (!userDoc.exists) { throw new Error('ملف المستخدم غير موجود.'); }
            const userData = userDoc.data();
            
            if (userData.adsWatchedToday >= MAX_ADS_PER_DAY) {
                return res.json({ success: false, message: 'لقد وصلت للحد الأقصى اليومي للمشاهدات.' });
            }

            const dueTimestamp = admin.firestore.Timestamp.fromMillis(Date.now() + (HOLD_DAYS * 24 * 60 * 60 * 1000));

            transaction.update(userRef, {
                pendingBalance: userData.pendingBalance + paymentToUser,
                adsWatchedToday: userData.adsWatchedToday + 1,
            });

            transaction.set(db.collection('earnings').doc(), {
                userId: userId, amount: paymentToUser, siteProfit: siteProfit,
                dueDate: dueTimestamp, status: 'pending', 
                watchedAt: admin.firestore.FieldValue.serverTimestamp()
            });
        });

        return res.json({ success: true, message: `تم إضافة ${paymentToUser.toFixed(2)} د.ج إلى رصيدك المعلق.` });
        
    } catch (error) {
        if (error.message.includes('الحد الأقصى اليومي')) {
             return res.json({ success: false, message: 'لقد وصلت للحد الأقصى اليومي للمشاهدات.' });
        }
        console.error("Watch Ad Error: ", error);
        return res.status(500).json({ success: false, message: 'حدث خطأ داخلي أثناء معالجة الدفع.' });
    }
});

// ----------------------------------------------------
// 3. نقطة نهاية التلجرام للإدارة (/api/telegram-webhook)
// ----------------------------------------------------

app.post('/api/telegram-webhook', async (req, res) => {
    const { message } = req.body;
    if (!message || message.chat.id.toString() !== ADMIN_TELEGRAM_ID) {
        return res.status(200).send('Unauthorized or irrelevant message');
    }

    const chatId = message.chat.id;
    const command = message.text.toLowerCase();

    try {
        if (command === '/checkpayments') {
            const released = await checkAndReleasePayments();
            await BOT.sendMessage(chatId, `تم تحرير ${released} دفعة مستحقة. يرجى التحقق من الأرصدة. (هذا يحل محل Cron Job)`);
        
        } else if (command === '/withdrawrequests') {
            const requests = await db.collection('withdrawals').where('status', '==', 'requested').limit(20).get();
            if (requests.empty) {
                await BOT.sendMessage(chatId, 'لا توجد طلبات سحب معلقة حالياً.');
            } else {
                let report = `🚨 **${requests.docs.length} طلب سحب معلق:**\n\n`;
                requests.docs.forEach(doc => {
                    const data = doc.data();
                    report += `💵 المبلغ: ${data.amount} د.ج\n🏦 بريدي موب: ${data.baridiMob}\n✅ أمر الدفع: /pay${doc.id.substring(0, 6)}\n\n`;
                });
                await BOT.sendMessage(chatId, report, { parse_mode: 'Markdown' });
            }
        
        } else if (command.startsWith('/pay')) {
            const withdrawalId = command.substring(4).trim();
            // يجب مطابقة الـ ID الكامل من قاعدة البيانات
            // (في التطوير المتقدم، يجب البحث عن الـ ID الذي يبدأ بهذه الأحرف)
            await BOT.sendMessage(chatId, `✅ تم تأكيد إرسال أمر الدفع للطلب رقم ${withdrawalId}. يرجى التنفيذ يدوياً عبر بريدي موب.`);
        
        } else {
            await BOT.sendMessage(chatId, 'الأوامر المتاحة: /checkpayments (لتحرير الدفعات القديمة), /withdrawrequests');
        }

    } catch (e) {
        console.error("Telegram error:", e);
        await BOT.sendMessage(chatId, `⚠️ حدث خطأ في النظام: ${e.message}`);
    }

    res.status(200).send('OK');
});

// ----------------------------------------------------
// 4. دالة تحرير الدفعات المستحقة (تُستدعى يدوياً أو بـ Cron Job Render)
// ----------------------------------------------------
async function checkAndReleasePayments() {
    const cutoffDate = admin.firestore.Timestamp.fromMillis(Date.now() - (HOLD_DAYS * 24 * 60 * 60 * 1000));
    
    const earningsSnapshot = await db.collection('earnings')
        .where('status', '==', 'pending')
        .where('dueDate', '<=', cutoffDate)
        .get();

    if (earningsSnapshot.empty) return 0;

    let releasedCount = 0;
    const updates = [];
    
    // استخدام batch للعمليات المتعددة (أكثر كفاءة)
    const batch = db.batch();
    
    earningsSnapshot.forEach(doc => {
        const earning = doc.data();
        const userRef = db.collection('users').doc(earning.userId);
        
        // تحديث رصيد المستخدم (سحبه إلى الرصيد المتاح)
        batch.update(userRef, {
            balance: admin.firestore.FieldValue.increment(earning.amount),
            pendingBalance: admin.firestore.FieldValue.increment(-earning.amount),
        });

        // تحديث حالة سجل الأرباح
        batch.update(doc.ref, {
            status: 'released',
            releasedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        releasedCount++;
    });

    await batch.commit();
    return releasedCount;
}

// نقطة نهاية (Endpoint) يستدعيها Render Cron Job يومياً
app.get('/api/release-payments', async (req, res) => {
    try {
        const releasedCount = await checkAndReleasePayments();
        return res.json({ success: true, message: `تم تحرير ${releasedCount} دفعة.` });
    } catch (e) {
        console.error("Release Payments Error:", e);
        return res.status(500).json({ success: false, message: 'فشل في تحرير الدفعات.' });
    }
});

// ----------------------------------------------------
// 5. بدء تشغيل الخادم
// ----------------------------------------------------

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    // **هام:** يجب عليك تعيين Webhook في التلجرام يدوياً لـ /api/telegram-webhook 
    // BOT.setWebhook('URL الخاص بـ Render /api/telegram-webhook'); 
});