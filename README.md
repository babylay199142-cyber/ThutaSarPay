# သုတစာပေ — ကိုယ်ပိုင် Hosting Server

စာအုပ်အသံဖိုင်နှင့် PDF ဖတ်ရှုနိုင်သော App ၏ ကိုယ်ပိုင် Server ဖြစ်ပါသည်။
အသုံးပြုသူများ Sign up/Login ဝင်နိုင်ပြီး သရဲ/တစ္ဆေအသံဇာတ်လမ်းနှင့်
ရုပ်ပြစာပေကဏ္ဍများကို တစ်လ 5,000 MMK (WavePay/KBZPay ပြေစာ) ဖြင့်
Unlock လုပ်နိုင်ပါသည်။ ကျန်ကဏ္ဍများ အခမဲ့ဖြစ်ပါသည်။

## လိုအပ်ချက်

- Node.js 22 သို့မဟုတ် အထက် (သို့မဟုတ် Docker)
- အသံဖိုင်/PDF တစ်ဖိုင်လျှင် 200MB အထိ တင်နိုင်ပါသည်။
  ဖိုင်များစွာ တင်မည်ဆိုလျှင် Disk နေရာ လုံလောက်သော Hosting ရွေးပါ။

## နည်းလမ်း ၁ — Docker ဖြင့် (အလွယ်ဆုံး)

```bash
cp .env.example .env
# .env ထဲတွင် ADMIN_EMAIL နှင့် ADMIN_PASSWORD ကို မိမိအချက်အလက်ဖြင့် ပြင်ပါ
docker compose up -d --build
```

ပြီးလျှင် Browser တွင် `http://localhost:3000` (သို့မဟုတ် Server IP:3000) ဖွင့်ပါ။

## နည်းလမ်း ၂ — Node တိုက်ရိုက်

```bash
npm install --omit=optional
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=your-strong-password npm start
```

## Hosting ရွေးချယ်စရာများ

- **VPS** (ဥပမာ Hetzner, DigitalOcean, Vultr): Docker တင်ပြီး အထက်ပါအတိုင်း run ပါ။
  Domain ရှိလျှင် Caddy/Nginx ဖြင့် HTTPS ချိတ်ပါ။
- **Railway / Render / Fly.io**: ဒီ project ကို GitHub သို့ တင်ပြီး
  Dockerfile ဖြင့် Deploy လုပ်ပါ။ Environment Variables တွင်
  `ADMIN_EMAIL` နှင့် `ADMIN_PASSWORD` ထည့်ပါ။
  **အရေးကြီး:** `data/` နှင့် `uploads/` အတွက် Persistent Volume/Disk
  ချိတ်ထားရပါမည်။ မဟုတ်လျှင် Restart ဖြစ်တိုင်း ဖိုင်များ ပျောက်ပါမည်။
  အခမဲ့ plan များတွင် Disk နေရာ နည်းပြီး Sleep ဖြစ်တတ်သဖြင့်
  အသုံးပြုသူများလာလျှင် Paid plan သို့မဟုတ် VPS ကို အကြံပေးပါသည်။

## Environment Variables

| အမည် | ရှင်းလင်းချက် |
|---|---|
| `ADMIN_EMAIL` | ပိုင်ရှင် Admin အကောင့် (ပထမဆုံး run ချိန်တွင် ဖန်တီးသည်) |
| `ADMIN_PASSWORD` | ပိုင်ရှင် Admin Password (ခိုင်မာစွာ ထားပါ) |
| `PORT` | Server Port (default 3000) |
| `DATA_DIR` | Database ထားရာနေရာ |
| `UPLOAD_DIR` | အသံဖိုင်/PDF/ပြေစာပုံများ ထားရာနေရာ |

Admin အကောင့်ဖြင့် App ထဲသို့ Login ဝင်လျှင် **Admin Dashboard** ပေါ်လာပြီး
စာအုပ်တင်/ပြင်/ဖျက်၊ ငွေပေးချေမှု အတည်ပြု/ပယ်ချ၊ အသုံးပြုသူအရေအတွက်နှင့်
နားဆင်/ဖတ်ရှု စာရင်းများ ကြည့်နိုင်ပါသည်။

## Android APK နှင့် ချိတ်ဆက်ရန်

APK သည် WebView ဖြင့် Server URL ကို ဖွင့်ပေးသော App ဖြစ်ပါသည်။
Server Deploy ပြီးလျှင် APK project ထဲရှိ URL ကို မိမိ Server လိပ်စာ
(ဥပမာ `https://app.yourdomain.com`) ဖြင့် ပြောင်းပြီး APK ကို ပြန်တည်ဆောက်ပါ။
ထိုအခါ အသုံးပြုသူများသည် Muse အမည်မပါသော ကိုယ်ပိုင် App ကိုသာ မြင်ရပါမည်။

## ပြေစာ အလိုအလျောက် စစ်ဆေးခြင်း

`tesseract.js` တင်ထားလျှင် (optional) ပြေစာပုံထဲမှ အမည် (Nay Zin Latt) နှင့်
ပမာဏ (5,000) ကို OCR ဖြင့် စစ်ပြီး မှန်ကန်လျှင် အလိုအလျောက် Unlock ပေးပါသည်။
မသေချာလျှင် ပိုင်ရှင် စစ်ဆေးရန် စောင့်ဆိုင်းအခြေအနေသို့ ရောက်ပါသည်။
ပြေစာပုံ ထပ်သုံးခြင်းကိုလည်း တားဆီးထားပါသည်။

## Backup

`data/` (Database) နှင့် `uploads/` (ဖိုင်များ) ကို ပုံမှန် Backup ကူးထားပါ။
