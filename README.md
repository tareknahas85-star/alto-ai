# Alto Clean v0.1.0

تطبيق سطح مكتب ذكي **نظيف وبسيط من الصفر** مبني على نواة معزولة (`Harness`) مستوحاة من انضباط معمارية ZadLoop — بدون أي إرث من النسخ القديمة.

## مبادئ التصميم في v0.1.0
- **عملية محرك معزولة بالكامل (`utilityProcess.fork`)**: صفر استيراد لـ `electron` داخل `src/harness/`، متوافقة مع `app.asar` على Windows، مع نافذة استرداد معزولة (`recovery.html`).
- **10 قنوات IPC فقط** (`src/main/desktop-ipc.ts`) محمية بـ `installIpcSenderGuard`.
- **9 أدوات أساسية صلبة فقط** (`src/harness/builtin-tools.ts`): `echo_time`, `read_spill`, `fs_read`, `fs_write`, `fs_edit`, `fs_mkdir`, `fs_list`, `fs_search`, `shell_exec`.
- **سجل جلسات `Append-Only JSONL`** هو مصدر الحقيقة الوحيد، مع استرداد تلقائي للأسطر المقطوعة وإغلاق الـ `tool/call` المعلّقة.
- **إعداد مزوّدين شفاف مع زر «فحص الاتصال» الحقيقي** عبر Harness قبل الحفظ، وتشفير المفاتيح عبر Electron `safeStorage`.
- **صمود عالٍ للمهام الطويلة:** تصنيف أخطاء دقيق (`DEGRADED` → `SERVER`)، تخطي الموديلات المبرَّدة قبل حد المحاولات، انتظار قصير للـ `429`، ترقية الموديل الناجح (`sticky winner`)، `spill` ذرّي مع تحقق `SHA-256`، وضغط سياق متوازن لا يقطع أزواج `tool_call`/`tool_result`.

## الأوامر
```bash
npm test       # اختبارات Pure-Node بدون electron stub
npm run typecheck
npm run build
npm run build:win
```

## خارطة الإضافات التدريجية (بعد إثبات الاستقرار)
- **v0.2**: الجدولة (مع دمج الفترات الفائتة وIANA timezones).
- **v0.3**: أدوات الويب (`web_fetch` محمية ضد SSRF) + فاحص وقارئ Office بـ JS نقي (`office_verify`, `office_read`).
- **v0.4**: الإدخال الصوتي الاختياري.
- **v0.5**: جسر MCP اختياري معزول.
