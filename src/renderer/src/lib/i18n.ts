export type UiLang = 'ar' | 'en'

export const LANG_STORAGE_KEY = 'alto-clean:lang'

export function loadSavedLang(): UiLang | null {
  try {
    const raw = localStorage.getItem(LANG_STORAGE_KEY)
    if (raw === 'ar' || raw === 'en') return raw
  } catch {
    /* ignore */
  }
  return null
}

export function saveLang(lang: UiLang): void {
  try {
    localStorage.setItem(LANG_STORAGE_KEY, lang)
  } catch {
    /* ignore */
  }
}

export function applyDocumentLang(lang: UiLang): void {
  document.documentElement.lang = lang
  document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr'
}

export interface UiStrings {
  langName: string
  otherLangShort: string
  toggleLangTitle: string
  welcomeTitle: string
  welcomeSub: string
  newChat: string
  projects: string
  generalChats: string
  allChats: string
  searchChats: string
  noSessions: string
  noMatchingSessions: string
  memory: string
  skills: string
  connectors: string
  providers: string
  connected: string
  disconnected: string
  themeToLight: string
  themeToDark: string
  addProject: string
  removeProject: string
  detachFolder: string
  attachFolder: string
  restartHarness: string
  exportMd: string
  permSmart: string
  permStrict: string
  permAuto: string
  send: string
  sendInbox: string
  stop: string
  composerPlaceholder: string
  composerRunningPlaceholder: string
  settingsTitle: string
  uiLanguage: string
  personalAccountsTitle: string
  personalAccountsSub: string
  refreshStatus: string
  loginBtn: string
  addBtn: string
  close: string
  saveSync: string
  saving: string
  modelVersionsNote: string
  deepseekNote: string
  deepseekOpenKeys: string
  geminiApiCardNote: string
  geminiKeyBadge: string
  accountBadge: string
  freeOnlyBadge: string
  apiKeyFreeBadge: string
  chooseOrchModel: string
  autoSmartBest: string
  planExecute: string
  effort: string
  searchModels: string
  refreshModelsTitle: string
  skillsTitle: string
  githubImportPlaceholder: string
  githubImportBtn: string
  githubImporting: string
  memoryTitle: string
  memoryAutoLearnTitle: string
  memoryAutoLearnDesc: string
  memoryAutoBadge: string
  memoryProjectTab: string
  memoryGlobalTab: string
  memorySaveProject: string
  memorySaveGlobal: string
}

const AR: UiStrings = {
  langName: 'العربية',
  otherLangShort: 'EN',
  toggleLangTitle: 'Switch to English (LTR)',
  welcomeTitle: 'اختر لغة الواجهة · Choose Interface Language',
  welcomeSub: 'يمكنك تغيير اللغة في أي وقت من الإعدادات أو الشريط الجانبي.',
  newChat: 'محادثة جديدة',
  projects: 'المشاريع',
  generalChats: 'محادثات عادية (بدون مجلد)',
  allChats: 'كل المحادثات',
  searchChats: 'ابحث في المحادثات...',
  noSessions: 'لا توجد جلسات هنا بعد',
  noMatchingSessions: 'لا توجد نتائج مطابقة',
  memory: 'الذاكرة',
  skills: 'السكيلز',
  connectors: 'الموصلات',
  providers: 'المزوّدون',
  connected: 'متصل',
  disconnected: 'غير متصل',
  themeToLight: 'التبديل إلى الثيم الفاتح',
  themeToDark: 'التبديل إلى الثيم الغامق',
  addProject: 'إضافة مجلد مشروع',
  removeProject: 'إزالة من القائمة (لا يحذف الملفات)',
  detachFolder: 'فصل المجلد (تحويل لمحادثة عادية)',
  attachFolder: 'ربط مجلد مشروع بهذه المحادثة',
  restartHarness: 'إعادة تشغيل المحرك',
  exportMd: 'تصدير المحادثة كملف Markdown (.md)',
  permSmart: '🛡️ موافقة ذكية',
  permStrict: '🔒 موافقة صارمة',
  permAuto: '⚡ سماح تلقائي',
  send: 'إرسال',
  sendInbox: 'إرسال وسط الشغل',
  stop: 'إيقاف',
  composerPlaceholder: 'اكتب طلبك هنا... أو الصق صورة بـ Ctrl+V (Enter للإرسال، Shift+Enter لسطر جديد)',
  composerRunningPlaceholder: 'المهمة شغّالة — اكتب تعليمات إضافية لإرسالها وسط التشغيل (Inbox)...',
  settingsTitle: 'إعدادات المزوّدين والموديلات',
  uiLanguage: 'لغة الواجهة (Language)',
  personalAccountsTitle: 'تسجيل الدخول بحسابك الشخصي (Claude · ChatGPT · Gemini)',
  personalAccountsSub: 'يستخدم الأدوات الرسمية المثبّتة على جهازك (بدون نسخ Cookies أو مفاتيح). سجّل دخولك مرة واحدة ثم أضف المحرّك لقائمة الموديلات.',
  refreshStatus: 'تحديث الحالة',
  loginBtn: 'تسجيل الدخول',
  addBtn: 'إضافة',
  close: 'إغلاق',
  saveSync: 'حفظ ومزامنة',
  saving: 'جاري الحفظ...',
  modelVersionsNote: 'يسحب البرنامج أحدث الإصدارات فقط مع عرض رقم الإصدار الحقيقي لكل نموذج.',
  deepseekNote: 'DeepSeek لا يوفّر أداة CLI أو OAuth رسمية لتسجيل الدخول بالمتصفح حالياً — يُستخدم عبر مفتاح API رسمي فقط.',
  deepseekOpenKeys: 'مفاتيح DeepSeek',
  geminiApiCardNote: 'هذا القسم يستخدم مفتاح Gemini API (يسحب كل النماذج المفعّلة على مفتاحك: المجانية أو المدفوعة تلقائياً). للدخول بحساب Google استخدم Gemini CLI بالأعلى.',
  geminiKeyBadge: 'مفتاح API',
  accountBadge: 'حساب',
  freeOnlyBadge: 'مجاني فقط',
  apiKeyFreeBadge: 'مفتاحك',
  chooseOrchModel: 'اختر موديل الأوركستريتور / المخطط',
  autoSmartBest: '⚡ تلقائي ذكي (أفضل موديل)',
  planExecute: '🧠 خطة ← تنفيذ (Plan → Execute)',
  effort: 'الجهد (Effort)',
  searchModels: 'بحث في النماذج...',
  refreshModelsTitle: 'تحديث قائمة النماذج بأحدث الإصدارات من جميع المنصات',
  skillsTitle: 'مكتبة السكيلز (Lazy Skills · SKILL.md)',
  githubImportPlaceholder: 'رابط GitHub لمستودع أو مجلد أو ملف SKILL.md (مثال: https://github.com/owner/repo)',
  githubImportBtn: 'تحميل من GitHub',
  githubImporting: 'جاري التحميل...',
  memoryTitle: 'الذاكرة التفاعلية المعزولة (Scoped Memory)',
  memoryAutoLearnTitle: 'التعلّم التفاعلي التلقائي (Auto-Learn)',
  memoryAutoLearnDesc: 'يتعلّم البرنامج تفضيلاتك وقواعد كل مشروع تلقائياً بعد المحادثات ويحفظها دون تكرار أو أسرار.',
  memoryAutoBadge: '✨ تلقائي',
  memoryProjectTab: 'ذاكرة هذا المشروع',
  memoryGlobalTab: 'الذاكرة العامة',
  memorySaveProject: 'حفظ في ذاكرة المشروع',
  memorySaveGlobal: 'حفظ في الذاكرة العامة'
}

const EN: UiStrings = {
  langName: 'English',
  otherLangShort: 'ع',
  toggleLangTitle: 'التبديل إلى العربية (RTL)',
  welcomeTitle: 'Choose Interface Language · اختر لغة الواجهة',
  welcomeSub: 'You can switch the language anytime from Settings or the sidebar.',
  newChat: 'New Chat',
  projects: 'Projects',
  generalChats: 'General Chats (no folder)',
  allChats: 'All Chats',
  searchChats: 'Search chats...',
  noSessions: 'No sessions here yet',
  noMatchingSessions: 'No matching results',
  memory: 'Memory',
  skills: 'Skills',
  connectors: 'Connectors',
  providers: 'Providers',
  connected: 'Connected',
  disconnected: 'Disconnected',
  themeToLight: 'Switch to light theme',
  themeToDark: 'Switch to dark theme',
  addProject: 'Add project folder',
  removeProject: 'Remove from list (keeps files)',
  detachFolder: 'Detach folder (switch to general chat)',
  attachFolder: 'Attach a project folder to this chat',
  restartHarness: 'Restart Harness engine',
  exportMd: 'Export chat as Markdown (.md)',
  permSmart: '🛡️ Smart Approval',
  permStrict: '🔒 Strict Approval',
  permAuto: '⚡ Auto Allow',
  send: 'Send',
  sendInbox: 'Send mid-run',
  stop: 'Stop',
  composerPlaceholder: 'Type your request... or paste an image with Ctrl+V (Enter to send, Shift+Enter newline)',
  composerRunningPlaceholder: 'Task running — type extra instructions to inject mid-run (Inbox)...',
  settingsTitle: 'Providers & Models Settings',
  uiLanguage: 'Interface Language',
  personalAccountsTitle: 'Sign in with Personal Account (Claude · ChatGPT · Gemini)',
  personalAccountsSub: 'Uses official local CLI tools installed on your machine (no cookie/key scraping). Sign in once, then add the engine.',
  refreshStatus: 'Refresh',
  loginBtn: 'Sign in',
  addBtn: 'Add',
  close: 'Close',
  saveSync: 'Save & Sync',
  saving: 'Saving...',
  modelVersionsNote: 'Pulls only the latest releases per family and shows exact versioned display names.',
  deepseekNote: 'DeepSeek does not currently provide an official desktop OAuth CLI — connect via official API key only.',
  deepseekOpenKeys: 'DeepSeek Keys',
  geminiApiCardNote: 'This card uses a Gemini API Key (lists every model enabled on your key — free or paid tier). For Google account CLI login, use Gemini CLI above.',
  geminiKeyBadge: 'API Key',
  accountBadge: 'Account',
  freeOnlyBadge: 'Free only',
  apiKeyFreeBadge: 'Your Key',
  chooseOrchModel: 'Choose Orchestrator / Planner Model',
  autoSmartBest: '⚡ Smart Auto (best model)',
  planExecute: '🧠 Plan → Execute',
  effort: 'Effort',
  searchModels: 'Search models...',
  refreshModelsTitle: 'Refresh latest model versions across all providers',
  skillsTitle: 'Skills Library (Lazy Skills · SKILL.md)',
  githubImportPlaceholder: 'GitHub repo, folder, or SKILL.md URL (e.g. https://github.com/owner/repo)',
  githubImportBtn: 'Import from GitHub',
  githubImporting: 'Importing...',
  memoryTitle: 'Interactive Scoped Memory',
  memoryAutoLearnTitle: 'Interactive Auto-Learn',
  memoryAutoLearnDesc: 'Automatically learns your lasting preferences & project conventions after chats, deduplicated and secret-free.',
  memoryAutoBadge: '✨ Auto',
  memoryProjectTab: 'Project Memory',
  memoryGlobalTab: 'Global Memory',
  memorySaveProject: 'Save to Project Memory',
  memorySaveGlobal: 'Save to Global Memory'
}

export function getUiStrings(lang: UiLang): UiStrings {
  return lang === 'en' ? EN : AR
}
