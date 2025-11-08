// backend/server.js
// ... (مكتبات وإعدادات) ...

// يتم سحب الإعدادات من متغيرات البيئة (Render)
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
const BOT_TOKEN = process.env.TELEGRAM_TOKEN;
const ADMIN_TELEGRAM_ID = process.env.ADMIN_TELEGRAM_ID; 
const PORT = process.env.PORT || 3000;

// تهيئة Firebase Admin SDK باستخدام المفتاح السري
admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
});
const db = admin.firestore();

// ... بقية الكود (Endpoints و Telegram Webhook) ...