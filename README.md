<!-- TANA-LAB-BRAND-V2-START -->
<p align="center">
  <img src="https://raw.githubusercontent.com/tareknahas85-star/tareknahas85-star/main/assets/banners/alto-ai.png" alt="Alto — TaNa Lab" width="100%">
</p>

<p align="center">
  <a href="https://github.com/tareknahas85-star"><img src="https://img.shields.io/badge/TaNa_Lab-Open_Source-0B192C?style=for-the-badge&logo=github&logoColor=00B4D8" alt="TaNa Lab"></a>
  <a href="https://www.youtube.com/shorts/AYkSSkHunvI"><img src="https://img.shields.io/badge/Video-%D8%B9%D8%B1%D8%A8%D9%8A-F15A24?style=for-the-badge&logo=youtube&logoColor=white" alt="فيديو بالعربي"></a>
  <a href="https://www.youtube.com/shorts/Wgq8rCb2rHM"><img src="https://img.shields.io/badge/Video-English-F15A24?style=for-the-badge&logo=youtube&logoColor=white" alt="Video in English"></a>
  <a href="https://github.com/tareknahas85-star/alto-ai/releases/latest"><img src="https://img.shields.io/badge/Download-Latest_Release-00B4D8?style=for-the-badge&logo=github&logoColor=white" alt="Latest Release"></a>
</p>
<!-- TANA-LAB-BRAND-V2-END -->

<div align="center">

# Alto

**وكيل ذكاء اصطناعي على كمبيوترك: بيخطط، بينفّذ، وما بيعمل شي حساس بلا موافقتك.**

*A desktop AI agent for Windows and Ubuntu that plans, builds, and asks before it acts.*

[![License: MIT](https://img.shields.io/badge/license-MIT-D84A32.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/tareknahas85-star/alto-ai?color=D84A32)](https://github.com/tareknahas85-star/alto-ai/releases/latest)

![Alto](docs/screenshot-home-ar.png)

</div>

---

## ⚡ التثبيت بسطر واحد · One-line install

**ويندوز** — افتح PowerShell والصق:

***Windows** — open PowerShell and paste:*

```powershell
irm https://raw.githubusercontent.com/tareknahas85-star/alto-ai/master/scripts/install.ps1 | iex
```

**أوبونتو / ديبيان** — بالتيرمينال:

***Ubuntu / Debian** — in a terminal:*

```bash
curl -fsSL https://raw.githubusercontent.com/tareknahas85-star/alto-ai/master/scripts/install-linux.sh | bash
```

بينزّل آخر نسخة من [الإصدارات](https://github.com/tareknahas85-star/alto-ai/releases/latest)، بيتأكد من بصمة SHA-256، وبيثبّتها.

*It downloads the latest release, checks its SHA-256, and installs it.*

---

## 🇸🇾 بالعربي

**Alto** برنامج ويندوز ولينكس بيشتغل معك على مشاريعك: بتطلب منو، وهو بيوزّع الشغل على النموزج المناسب من حساباتك ومفاتيحك.

### شو بيعمل؟

- **منسّق متعدد المزوّدين**: حسابات CLI الشخصية (Claude وChatGPT Codex وGemini) ومزوّدين API (OpenRouter وAPInex وNVIDIA NIM وGemini وDeepSeek وOllama، وأي رابط متوافق مع OpenAI).
- **فرز النماذج**: تبويب بيفرز نماذجك حسب قدرتها (صور، صوت، مستندات...)، وبتخلي كل قدرة تلقائية أو بتربطها بنموذج واحد.
- **نسخة احتياطية**: صدّر كل بياناتك بملف مقفول بكلمة سر، واستوردها على أي جهاز.
- **ضغط المشروع**: مؤشر لامتلاء المحادثة، وزر بيلخّص المشروع بذاكرتو.
- **نوتس**: مكان لأفكارك، وبتعلّم عليها لما تخلص.
- **خطة ثم تنفيذ**: خطوات واضحة، وفحص للنتيجة، وعرض للتعديلات مع زر تراجع.
- **موافقة قبل التنفيذ**: بطاقة صلاحيات قبل العمليات الحساسة.
- **ذاكرة ومهارات**: ذاكرة عامة وذاكرة لكل مشروع، ومهارات `SKILL.md` بتستورد من GitHub.
- **موصلات**: Google Workspace وGitHub وPlaywright عن طريق MCP.
- **ملفات ووسائط**: PDF وWord وExcel وPowerPoint، وقراءة صور، وتوليد صور، وتحويل الصوت لنص.
- **عربي وإنجليزي** مع وضع نهاري وليلي.
- **تحديث من جوّا البرنامج** (ويندوز): من زر **About & Updates** بأسفل القائمة الجانبية. على لينكس شغّل تعليمة التثبيت مرة تانية.

### لينكس

- أدوات التحكم بسطح المكتب وفتح البرامج بتشتغل على ويندوز بس.
- حفظ المفاتيح بدو خزنة مفاتيح النظام (موجودة بأوبونتو العادي مع سطح المكتب). بدونها، متل أوبونتو جوّا ويندوز (WSL)، البرنامج ما بيحفظ المفتاح مكشوف وبيرفض الحفظ.

![المزوّدين](docs/screenshot-providers-ar.png)

### التنزيل اليدوي

نزّل `Alto-<النسخة>-setup.exe` من [صفحة الإصدارات](https://github.com/tareknahas85-star/alto-ai/releases/latest) وشغّلو (أو على لينكس `.deb` / `.AppImage`). البرنامج مو موقّع رقمياً، فإذا طلع تحذير SmartScreen اضغط «More info» ثم «Run anyway».

### الخصوصية

مفاتيحك بتنحفظ مشفّرة على جهازك. طلباتك بتروح للمزوّدين اللي أنت بتفعّلهم.

---

## 🇬🇧 In English

**Alto** is a desktop agent for Windows and Ubuntu that works inside your projects and routes each request to a suitable model from your own accounts and keys.

### Features

- **Multi-provider orchestrator**: personal CLI accounts (Claude, ChatGPT Codex, Gemini) and API providers (OpenRouter, APInex, NVIDIA NIM, Gemini, DeepSeek, Ollama, any OpenAI-compatible endpoint).
- **Models by ability**: a tab sorts your models by what they can do (images, audio, documents...); leave each on Auto or tie it to one model.
- **Backup**: export everything to one password-locked file and import it on any computer.
- **Compact the project**: see how full a chat is, and summarise the project into its memory.
- **Notes**: a place for ideas; tick them off when done.
- **Plan, then execute**: visible steps, result checks, and per-turn diffs with Undo.
- **Approval first**: a permission card before sensitive actions.
- **Memory and skills**: global and per-project memory, plus `SKILL.md` skills with GitHub import.
- **Connectors**: Google Workspace, GitHub and Playwright over MCP.
- **Files and media**: PDF, Word, Excel, PowerPoint, vision, image generation, voice transcription.
- **Arabic and English** UI, light and dark themes.
- **In-app updates** (Windows) from **About & Updates**; on Linux, run the install command again.

![Alto, English light theme](docs/screenshot-home-en.png)

### On Linux

- Desktop-control tools and app launching are Windows-only.
- Saving API keys needs a system keyring, which a regular Ubuntu desktop has. Without one (for example WSL), Alto refuses to save the key rather than store it unencrypted.

### Manual install

Download `Alto-<version>-setup.exe` from [Releases](https://github.com/tareknahas85-star/alto-ai/releases/latest) and run it (on Linux, the `.deb` or `.AppImage`). The installer is not code-signed, so Windows SmartScreen may warn you.

### Privacy

API keys are stored encrypted on your machine. Your requests go to the providers you enable.

---

## Development · للمطورين

```bash
npm install
npm run dev        # development mode
npm run typecheck  # TypeScript check
npm test           # unit tests
npm run build:win  # Windows installer into release/
npx electron-builder --linux  # AppImage and deb, on Linux, after `npm run build`
```

## License · الرخصة

MIT © 2026 Tarek Nahas — see [LICENSE](LICENSE).
