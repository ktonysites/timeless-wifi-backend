/**
 * Timeless WiFi - Production Backend (Polling Architecture)
 * Dependencies: npm install express cors axios dotenv node-routeros @supabase/supabase-js
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const RouterOSAPI = require('node-routeros');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const portalOrigin = (process.env.PORTAL_ORIGIN || '').trim();
app.use(cors({ origin: portalOrigin || true }));
app.use(express.json({ limit: '32kb' }));

app.get('/health', (req, res) => {
    res.status(200).json({ ok: true, service: 'timeless-wifi-backend' });
});

// ==========================================
// ENVIRONMENT & DB CONFIGURATION
// ==========================================
const config = {
    server: {
        port: process.env.PORT || 5000,
        isProd: process.env.NODE_ENV === 'production'
    },
    mpesa: {
        enabled: process.env.MPESA_ENABLED === 'true',
        env: process.env.MPESA_ENV || 'sandbox',
        consumerKey: (process.env.MPESA_CONSUMER_KEY || '').trim(),
        consumerSecret: (process.env.MPESA_CONSUMER_SECRET || '').trim(),
        shortcode: (process.env.MPESA_SHORTCODE || '').trim(),
        passkey: (process.env.MPESA_PASSKEY || '').trim(),
        callbackUrl: (process.env.MPESA_CALLBACK_URL || '').trim(),
        transactionType: process.env.MPESA_TRANSACTION_TYPE || 'CustomerPayBillOnline',
        baseUrl: process.env.MPESA_ENV === 'production' 
            ? 'https://api.safaricom.co.ke' 
            : 'https://sandbox.safaricom.co.ke'
    }
};

const mikrotikConfig = {
    enabled: process.env.MIKROTIK_ENABLED === 'true',
    host: process.env.MIKROTIK_HOST || '192.168.88.1',
    port: parseInt(process.env.MIKROTIK_PORT) || 8728,
    user: process.env.MIKROTIK_USER || 'admin',
    password: process.env.MIKROTIK_PASSWORD || ''
};

const profileMap = {
    'pkg_30m': 'Profile_30M', 'pkg_1h': 'Profile_1H',
    'pkg_2h': 'Profile_2H', 'pkg_3h': 'Profile_3H',
    'pkg_6h': 'Profile_6H', 'pkg_12h': 'Profile_12H',
    'pkg_24h': 'Profile_24H', 'pkg_1w': 'Profile_2W', 'pkg_2w': 'Profile_2W',
    'pkg_1m': 'Profile_1M', 'pkg_3m': 'Profile_3M',
    'pkg_6m': 'Profile_6M', 'pkg_night': 'Profile_Night'
};

// Initialize Supabase (if configured) for Render persistence
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
const supabase = (supabaseUrl && supabaseKey) ? createClient(supabaseUrl, supabaseKey) : null;

// In-Memory Fallback DB (Used if Supabase is missing)
const localTransactions = new Map();

// ==========================================
// DATABASE ABSTRACTION LAYER
// ==========================================
const db = {
    async save(tx) {
        if (supabase) {
            const { error } = await supabase.from('transactions').insert(tx);
            if (error) console.error('❌ Supabase Insert Error:', error.message);
        }
        localTransactions.set(tx.id, tx);
    },
    async update(id, updates) {
        if (supabase) {
            const { error } = await supabase.from('transactions').update(updates).eq('id', id);
            if (error) console.error('❌ Supabase Update Error:', error.message);
        }
        if (localTransactions.has(id)) {
            localTransactions.set(id, { ...localTransactions.get(id), ...updates });
        }
    },
    async get(id) {
        if (supabase) {
            const { data } = await supabase.from('transactions').select('*').eq('id', id).single();
            if (data) return data;
        }
        return localTransactions.get(id);
    },
    async getNextPendingSync() {
        if (supabase) {
            const { data } = await supabase.from('transactions')
                .select('*')
                .eq('status', 'SUCCESS')
                .eq('mikrotik_sync', 'PENDING')
                .order('created_at', { ascending: true })
                .limit(1);
            if (data && data.length > 0) return data[0];
            return null;
        }
        // Fallback search
        for (const tx of localTransactions.values()) {
            if (tx.status === 'SUCCESS' && tx.mikrotik_sync === 'PENDING') return tx;
        }
        return null;
    }
};

// ==========================================
// UTILITIES
// ==========================================

let cachedDarajaToken = null;
let tokenExpiryTime = null;

/**
 * Generate & Cache OAuth Token for Safaricom Daraja API
 */
async function getDarajaToken() {
    // Return cached token if valid (Buffer time of 5 mins to be safe)
    if (cachedDarajaToken && tokenExpiryTime && Date.now() < (tokenExpiryTime - 300000)) {
        return cachedDarajaToken;
    }

    const credentials = Buffer.from(`${config.mpesa.consumerKey}:${config.mpesa.consumerSecret}`).toString('base64');
    const authUrl = `${config.mpesa.baseUrl}/oauth/v1/generate?grant_type=client_credentials`;
    
    try {
        const response = await axios.get(authUrl, {
            headers: { Authorization: `Basic ${credentials}` },
            timeout: 8000 
        });
        
        cachedDarajaToken = response.data.access_token;
        // Daraja tokens expire in 3599 seconds
        tokenExpiryTime = Date.now() + (parseInt(response.data.expires_in) * 1000);
        return cachedDarajaToken;
    } catch (error) {
        console.error("❌ Daraja Auth Error:", error?.response?.data || error.message);
        throw new Error("Failed to authenticate with Safaricom");
    }
}

function formatPhoneNumber(phone) {
    let formatted = phone.toString().replace(/\D/g, ''); 
    if (formatted.startsWith('0')) return `254${formatted.slice(1)}`;
    if (formatted.startsWith('254')) return formatted;
    if (formatted.length === 9) return `254${formatted}`;
    return formatted;
}

/**
 * Create hotspot user on MikroTik router via RouterOS API
 */
async function createHotspotUser(mac, packageId) {
    if (!mikrotikConfig.enabled || !mikrotikConfig.host) {
        console.log('⚠️ MikroTik integration disabled, skipping direct API sync.');
        return false;
    }

    const profile = profileMap[packageId] || 'default';
    const ros = new RouterOSAPI({
        host: mikrotikConfig.host,
        user: mikrotikConfig.user,
        password: mikrotikConfig.password,
        port: mikrotikConfig.port,
        timeout: 3000 // Fast fail for cloud deployments hitting unreachable local IPs
    });

    try {
        await ros.connect();
        const safeMac = mac.replace(/:/g, '').replace(/-/g, '');
        
        try {
            await ros.write(['/ip/hotspot/user/add', [
                `=name=${safeMac}`,
                `=password=${safeMac}`,
                `=profile=${profile}`
            ]]);
            console.log(`✅ MikroTik user created directly: ${safeMac} (${profile})`);
        } catch (addError) {
            console.warn(`⚠️ MikroTik add failed, attempting update...`);
            await ros.write(['/ip/hotspot/user/set', [
                `=[find name=${safeMac}]`,
                `=profile=${profile}`
            ]]);
            console.log(`✅ MikroTik user profile updated directly: ${safeMac} (${profile})`);
        }
        return true;
    } catch (error) {
        console.error('❌ Direct MikroTik connection timeout. Falling back to Polling Queue.');
        return false;
    } finally {
        try { await ros.close(); } catch (e) {} // Prevent connection leaks
    }
}

// ==========================================
// ROUTES
// ==========================================

app.post('/api/v1/pay', async (req, res) => {
    try {
        if (!config.mpesa.enabled) {
            return res.status(503).json({ success: false, message: "M-Pesa payments are disabled." });
        }

        const { phone, amount, packageId, mac } = req.body || {};
        if (!phone || amount === undefined || !packageId || !mac) {
            return res.status(400).json({ message: "Missing required fields." });
        }

        const formattedPhone = formatPhoneNumber(phone);
        if (!/^254(7|1)\d{8}$/.test(formattedPhone)) {
            return res.status(400).json({ message: "Enter a valid Kenyan mobile number." });
        }

        const safeAmount = Math.ceil(Number(amount));
        if (!Number.isFinite(safeAmount) || safeAmount < 1 || safeAmount > 10000) {
            return res.status(400).json({ message: "Invalid payment amount." });
        }
        if (!/^[A-Za-z0-9_.:-]{2,80}$/.test(String(packageId))) {
            return res.status(400).json({ message: "Invalid package." });
        }
        if (!/^[A-Za-z0-9:.-]{6,80}$/.test(String(mac))) {
            return res.status(400).json({ message: "Invalid device identifier." });
        }

        console.log(`📤 Initiating STK Push: ${safeAmount} KES to ${formattedPhone} for MAC: ${mac}`);

        const token = await getDarajaToken();
        const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
        const password = Buffer.from(`${config.mpesa.shortcode}${config.mpesa.passkey}${timestamp}`).toString('base64');

        const payload = {
            BusinessShortCode: config.mpesa.shortcode,
            Password: password,
            Timestamp: timestamp,
            TransactionType: config.mpesa.transactionType, 
            Amount: safeAmount, 
            PartyA: formattedPhone,
            PartyB: config.mpesa.shortcode,
            PhoneNumber: formattedPhone,
            CallBackURL: config.mpesa.callbackUrl,
            AccountReference: "TimelessWiFi",
            TransactionDesc: `Package: ${packageId}`
        };

        const pushUrl = `${config.mpesa.baseUrl}/mpesa/stkpush/v1/processrequest`;
        const response = await axios.post(pushUrl, payload, {
            headers: { Authorization: `Bearer ${token}` },
            timeout: 10000 
        });

        if (response.data.ResponseCode !== "0") {
            throw new Error(response.data.errorMessage || "Daraja rejected the request");
        }

        const checkoutReqId = response.data.CheckoutRequestID;

        // Save transaction to DB
        await db.save({
            id: checkoutReqId,
            status: 'PENDING',
            phone: formattedPhone,
            mac,
            package_id: packageId,
            amount: safeAmount,
            created_at: new Date().toISOString(),
            mikrotik_sync: 'PENDING'
        });

        res.json({ success: true, transactionId: checkoutReqId });

    } catch (error) {
        console.error("❌ STK Push Error:", error?.response?.data || error.message);
        res.status(500).json({
            success: false,
            message: "Payment service is currently unreachable."
        });
    }
});

// Standardized route to /api/v1/mpesa/callback
app.post('/api/v1/mpesa/callback', async (req, res) => {
    // 1. Acknowledge Safaricom immediately
    res.status(200).json({ ResultCode: 0, ResultDesc: "Accepted" });

    try {
        const callbackData = req.body?.Body?.stkCallback;
        if (!callbackData) return;

        const checkoutReqId = callbackData.CheckoutRequestID;
        const resultCode = callbackData.ResultCode;
        const resultDesc = callbackData.ResultDesc;

        const tx = await db.get(checkoutReqId);
        if (!tx) {
            console.warn(`⚠️ Callback received for unknown transaction: ${checkoutReqId}`);
            return;
        }

        if (resultCode === 0) {
            console.log(`✅ Payment Success! MAC: ${tx.mac}. Amount: ${tx.amount}`);
            
            const meta = callbackData.CallbackMetadata?.Item || [];
            const receiptObj = meta.find(item => item.Name === 'MpesaReceiptNumber');
            
            // Try direct API first
            const userCreated = await createHotspotUser(tx.mac, tx.package_id);
            
            await db.update(checkoutReqId, {
                status: 'SUCCESS',
                receipt: receiptObj ? receiptObj.Value : 'N/A',
                mikrotik_sync: userCreated ? 'DONE' : 'PENDING'
            });
            
        } else {
            console.log(`❌ Payment Failed [Code: ${resultCode}]. MAC: ${tx.mac}. Reason: ${resultDesc}`);
            await db.update(checkoutReqId, {
                status: 'FAILED',
                reason: resultDesc
            });
        }
    } catch (error) {
        console.error("❌ Callback Processing Error:", error);
    }
});

app.get('/api/v1/status/:id', async (req, res) => {
    const tx = await db.get(req.params.id);
    
    if (!tx) {
        return res.status(404).json({ success: false, message: "Transaction not found." });
    }

    const response = {
        success: true,
        status: tx.status,
        reason: tx.reason
    };

    // Never expose HotSpot credentials before the callback confirms payment.
    if (tx.status === 'SUCCESS') {
        response.username = tx.mac;
        response.password = tx.mac;
    }

    res.json(response);
});

// ==========================================
// MIKROTIK POLLING ENDPOINTS (NAT BYPASS)
// ==========================================

app.get('/api/v1/router/sync', async (req, res) => {
    // Fetch oldest pending successful transaction
    const tx = await db.getNextPendingSync();
    
    if (tx) {
        const profile = profileMap[tx.package_id] || 'default';
        return res.send(`${tx.id},${tx.mac},${profile}`);
    }
    
    res.send("NONE");
});

app.get('/api/v1/router/confirm/:id', async (req, res) => {
    const txId = req.params.id;
    const tx = await db.get(txId);
    
    if (tx) {
        await db.update(txId, { mikrotik_sync: 'DONE' });
        console.log(`🔌 [Router] Acknowledged activation for transaction ${txId}`);
    }
    res.send("OK");
});

// ==========================================
// SYSTEM TASKS
// ==========================================

// In-Memory Stale Cleanup (Only applies if Supabase is NOT active)
setInterval(() => {
    if (supabase) return; // Supabase handles its own storage
    
    const oneHourAgo = Date.now() - (60 * 60 * 1000);
    let deletedCount = 0;
    for (const [key, tx] of localTransactions.entries()) {
        const txTime = new Date(tx.created_at).getTime();
        if (txTime < oneHourAgo) {
            localTransactions.delete(key);
            deletedCount++;
        }
    }
    if (deletedCount > 0) console.log(`🧹 Cleaned up ${deletedCount} local stale transactions.`);
}, 60 * 60 * 1000);

// ==========================================
// START SERVER
// ==========================================
app.listen(config.server.port, '0.0.0.0', () => {
    console.log(`🚀 Timeless WiFi Backend running on port ${config.server.port}`);
    console.log(`🌍 M-Pesa Env: ${config.mpesa.env.toUpperCase()}`);
    console.log(`🗄️ Database: ${supabase ? 'SUPABASE ACTIVE' : 'IN-MEMORY FALLBACK (WARNING: Ephemeral)'}`);
    console.log(`📡 Architecture: Polling (NAT Bypass)`);
});