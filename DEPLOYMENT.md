# Timeless WiFi Portal Deployment

## Local verification

Install dependencies and start the API:

```bash
npm install
npm start
```

Verify the health endpoint:

```text
http://localhost:5000/health
```

It should return JSON containing `"ok": true`.

## Render deployment

Create a Render Web Service from this repository. Use:

```text
Build command: npm install
Start command: node server.js
Health check path: /health
Plan: Free for testing
```

Set the environment variables from `.env.example` in the Render dashboard. Never commit `.env` or any Daraja credentials.

The free Render service may sleep after inactivity and its local filesystem is temporary. Supabase is included as the persistence layer when `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are configured. Create a `transactions` table with columns matching the object saved by `server.js`, including `id`, `status`, `phone`, `mac`, `package_id`, `amount`, `created_at`, `mikrotik_sync`, `receipt`, and `reason`.

Use a public HTTPS callback URL:

```text
https://YOUR-SERVICE.onrender.com/api/v1/mpesa/callback
```

## HotSpot page configuration

Set `BACKEND_URL` in the RouterOS-served `login.html` to the deployed HTTPS API base URL:

```javascript
const BACKEND_URL = 'https://YOUR-SERVICE.onrender.com/api/v1';
```

Add the Render hostname to **IP → Hotspot → Walled Garden** so unauthorised clients can call the payment API:

```text
YOUR-SERVICE.onrender.com
```

Retain the original RouterOS HotSpot files, including `api.json`, `md5.js`, `alogin.html`, `status.html`, `logout.html`, and `redirect.html`.

## MikroTik authorization

A hosted service on the public Internet cannot normally reach `192.168.88.1` or `10.10.10.1`. Keep `MIKROTIK_ENABLED=false` unless the router is connected to the backend through a secured VPN or another authenticated private path.

For the initial test, create a normal local user under **IP → Hotspot → Users**. For production automation, implement either a secured router polling script or a RADIUS/User Manager integration. Do not expose RouterOS API port 8728 directly to the public Internet.
