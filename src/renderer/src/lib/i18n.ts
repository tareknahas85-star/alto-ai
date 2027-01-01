import { deleteChatMessage } from './ui-rules'
import type { Capability } from '../types'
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
  // General & Language
  otherLangShort: string
  toggleLangTitle: string
  welcomeTitle: string
  welcomeSub: string
  welcomeArSub: string
  welcomeEnSub: string
  close: string
  cancel: string
  save: string
  delete: string
  edit: string
  enabled: string
  disabled: string
  on: string
  off: string
  saveSync: string
  saving: string
  confirmDeleteSession: (files: string[] | null) => string
  confirmRemoveProject: string
  confirmDeleteServer: string
  confirmUnsavedClose: string
  confirmDeleteSkill: string

  // Sidebar
  newChat: string
  projects: string
  generalChats: string
  allChats: string
  searchChats: string
  noSessions: string
  noMatchingSessions: string
  runningInBg: string
  deleteSessionTitle: string
  memory: string
  skills: string
  connectors: string
  providers: string

  // Topbar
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
  permTitle: string
  permSmart: string
  permStrict: string
  permAuto: string
  mcpPopoverTitle: string
  defaultSessionTitle: string
  userLabel: string

  // ChatView
  send: string
  sendInbox: string
  stop: string
  stopTitle: string
  composerPlaceholder: string
  composerRunningPlaceholder: string
  emptyNoProviderTitle: string
  emptyNoProviderSub: string
  emptyNoProviderBtn: string
  emptyReadyTitle: string
  emptyReadySub: string
  inboxBadge: string
  runningStatus: string
  failedStatus: string
  okStatus: string
  longCmdWarn: (len: number) => string
  allowOnce: string
  allowSession: string
  allowToolSession: string
  deny: string
  copyMsg: string
  copiedMsg: string
  forkFromHere: string
  forkCreatedNote: string
  cliProxyClosedBadge: string
  continueBtn: string
  continuePrompt: string
  fileModifiedOne: string
  fileModifiedMany: string
  showDiff: string
  hideDiff: string
  undo: string
  undone: string
  openFile: string
  openFolder: string
  newFileTag: string
  removeAttachment: string
  attachTitle: string
  voiceTitle: string
  voiceUnsupported: string
  voiceTooShort: string
  voiceTranscribing: string
  voiceDone: (model: string) => string
  voiceReadFail: string
  voiceMicFail: (err: string) => string
  fileTooLarge45: (name: string) => string
  largeTextWarn: (name: string) => string
  uploadingFile: (name: string) => string
  attachedFileOk: (name: string, kb: string) => string
  uploadFail: (err: string) => string
  undoSuccess: (count: number) => string
  undoConfirmModified: (files: string) => string
  undoNotRestored: (files: string) => string
  unsavedFiles: (count: number) => string
  abortedMsg: string
  planExecLabel: string
  autoModeLabel: string
  manualModeLabel: string
  stepOne: string
  stepMany: string
  storageHint: string
  toolsHint: (base: number, skills: number, mcp: number) => string
  slashPlanLabel: string
  slashPlanDesc: string
  slashPlanTpl: string
  slashFixLabel: string
  slashFixDesc: string
  slashFixTpl: string
  slashReviewLabel: string
  slashReviewDesc: string
  slashReviewTpl: string
  slashSkillsLabel: string
  slashSkillsDesc: string
  slashMemoryLabel: string
  slashMemoryDesc: string
  slashClearLabel: string
  slashClearDesc: string

  // Status notes (App.tsx)
  noteStarting: string
  noteRestarting: string
  noteRestartFail: (err: string) => string
  noteAddProjectFail: (err: string) => string
  noteSendFail: (err: string) => string
  noteAborted: string
  noteStepBlocked: (title: string, reason: string, resetsAt?: string) => string
  noteInboxQueued: string
  noteInboxClaimed: string
  noteAborting: string
  noteCompacted: string
  noteWaitingApproval: (tool: string) => string
  waitingApprovalHint: string
  noteToolRunning: (name: string) => string
  noteToolError: (name: string) => string
  noteToolDone: (name: string, ms: number) => string
  noteRetry: (attempt: number, model: string, code: string) => string
  noteFallback: (from: string, to: string) => string
  noteRouting: (intent: string, model: string, poolSize: number) => string
  noteCatalogRefreshed: (count: number) => string
  noteCatalogFail: (err: string) => string
  notifDoneTitle: string
  notifFailTitle: string
  notifApprovalTitle: string
  seeAttachmentsPrompt: string

  // ModelPicker
  noProviderShort: string
  chooseModel: string
  autoShort: string
  pickerTriggerTitle: string
  modelsCount: (n: number) => string
  personalAccountBadge: string
  apiKeyBadge: string
  freeOnlyBadge: string
  apiKeyFreeBadge: string
  accountBadge: string
  chooseOrchModel: string
  autoSmartBest: string
  planExecute: string
  effort: string
  searchModels: string
  refreshModelsTitle: string

  // SettingsModal
  settingsTitle: string
  uiLanguage: string
  personalAccountsSub: string
  refreshStatus: string
  loginBtn: string
  cliNotInstalled: string
  cliConnected: string
  cliNeedsLogin: string
  cliAlreadyAdded: (label: string) => string
  cliAddedMsg: (label: string) => string
  notes: string
  notesPlaceholder: string
  notesAdd: string
  notesEmpty: string
  notesUndo: string
  contextTitle: (percent: number) => string
  contextConfirm: (percent: number) => string
  contextBusy: string
  backupTab: string
  backupIntro: string
  backupPassword: string
  backupPasswordNote: string
  backupExport: string
  backupImport: string
  backupConfirmImport: string
  backupExported: (path: string) => string
  backupImported: (path: string) => string
  providersTab: string
  capTab: string
  modelListTab: string
  modelPickTab: string
  modelSource: (date: string) => string
  modelNoScores: string
  modelRefresh: string
  modelLoading: string
  modelEmpty: string
  modelSortLabel: string
  modelSorts: Record<'strength' | 'coding' | 'price', string>
  modelFilterLabel: string
  modelFilters: Record<'all' | 'account' | 'paid_key' | 'free', string>
  modelTools: string
  modelNoTools: string
  modelUnknown: string
  modelReads: Record<'image' | 'audio' | 'video' | 'file', string>
  modelMakes: Record<'image' | 'speech' | 'video', string>
  modelPriceIn: string
  modelPriceOut: string
  modelContext: (size: string) => string
  modelStrength: (score: number) => string
  modelMakersTitle: (count: number) => string
  modelUnratedTitle: (count: number) => string
  capIntro: string
  capLoading: string
  capAuto: string
  capFree: string
  capPaid: string
  capEmpty: string
  capMissing: (model: string) => string
  capNames: Record<Capability, string>
  capDescriptions: Record<Capability, string>
  googleVoiceTitle: string
  googleVoiceDesc: string
  googleFreeKeyBtn: string
  addApiProviderHint: string
  pickProviderToStart: string
  primaryRadioTitle: string
  primaryBadge: string
  moveUp: string
  moveDown: string
  nameLabel: string
  geminiApiCardNote: string
  modelVersionsNote: string
  paidLabel: string
  allLabel: string
  chooseFromModels: (n: number) => string
  customBaseUrlPlaceholder: string
  clearKey: string
  keepKeyPlaceholder: string
  autoPoolLabel: string
  orchRoleLabel: string
  roleAuto: string
  roleFast: string
  roleCoding: string
  rolePlanning: string
  testingBtn: string
  testConnBtn: string
  fetchingModelsBtn: string
  fetchModelsBtn: string
  noModelsFound: string
  connOk: (ms: number) => string
  connFail: string
  savedSynced: string
  saveFail: (err: string) => string

  // MemoryModal
  memoryTitle: string
  memoryAutoLearnTitle: string
  memoryAutoLearnDesc: string
  memoryAutoBadge: string
  memoryProjectTab: string
  memoryGlobalTab: string
  memoryNoProjectErr: string
  memoryNoProjectBanner: string
  memoryProjectPlaceholder: string
  memoryGlobalPlaceholder: string
  memorySaveProject: string
  memorySaveGlobal: string
  memoryEmpty: string
  memoryToolHint: string

  // About & Updates
  aboutBtn: string
  updateAvailableBadge: string
  aboutTitle: string
  aboutVersion: string
  aboutDeveloper: string
  aboutGithubLabel: string
  aboutEmailLabel: string
  aboutUpdatesTitle: string
  aboutCheckUpdates: string
  aboutChecking: string
  aboutUpToDate: string
  aboutNoReleases: string
  aboutUpdateFound: (ver: string) => string
  aboutDownloadInstall: string
  aboutDownloading: (pct: number) => string
  aboutVerifying: string
  aboutLaunching: string
  aboutLaunched: string
  aboutOpenReleases: string
  aboutReleaseNotes: string
  aboutCheckFailed: (err: string) => string

  // Empty state quick-start cards
  starter1Title: string
  starter1Desc: string
  starter1Prompt: string
  starter2Title: string
  starter2Desc: string
  starter2Prompt: string
  starter3Title: string
  starter3Desc: string
  starter3Prompt: string
  starter4Title: string
  starter4Desc: string
  starter4Prompt: string

  // SkillsModal
  skillsTitle: string
  githubImportPlaceholder: string
  githubImportBtn: string
  githubImporting: string
  skillsTabLocal: string
  skillsTabStarter: string
  skillsTabExternal: string
  skillsLazyNote: string
  skillNewBtn: string
  skillImportFolderBtn: string
  skillUploadBtn: string
  skillAiIdeaPlaceholder: string
  skillGeneratingBtn: string
  skillGenerateBtn: string
  skillNameLabel: string
  skillNamePlaceholder: string
  skillSlugLabel: string
  skillDescLabel: string
  skillDescPlaceholder: string
  skillBodyLabel: string
  skillSaveEnableBtn: string
  skillsLocalEmpty: string
  skillsExternalSearch: string
  skillsExternalScanning: string
  skillsExternalEmpty: string
  skillsImportedBtn: string
  skillsImportEnableBtn: string
  skillWorkingBtn: string
  skillPreviewTitle: string
  skillDeleteTitle: string
  skillScanFail: string
  skillDeleted: (name: string) => string
  skillGeneratedOk: string
  skillGenerateFail: (err: string) => string
  skillSavedOk: (name: string, slug: string) => string
  skillSaveFail: (err: string) => string
  skillImportedCount: (n: number, skipped: number) => string
  skillNoSkillMd: string
  skillImportFail: (err: string) => string
  skillUploadedOk: (name: string, slug: string) => string
  skillUploadFail: (err: string) => string
  skillImportedExtOk: (name: string, slug: string) => string
  skillGithubOk: (n: number, repo: string, branch: string, skipped: number, reviewRequired: boolean) => string
  skillGithubFail: (err: string) => string

  // McpModal
  mcpTitle: string
  mcpTabConnectors: string
  mcpTabCustom: string
  mcpConnectorsIntro: string
  mcpConnectorsScanning: string
  mcpConnectedTools: (n: number) => string
  mcpConnecting: string
  mcpConnError: string
  mcpConfiguredLazy: string
  mcpNotInstalled: string
  mcpRuntimeReady: string
  mcpRuntimeMissing: string
  mcpGoogleReady: string
  mcpInChat: string
  mcpSetupBtn: string
  mcpSavedLabel: string
  mcpKeepSavedPlaceholder: string
  mcpAutoDetected: string
  mcpAdvancedOauth: string
  mcpConnectingBtn: string
  mcpRecheckBtn: string
  mcpOneClickBtn: string
  mcpSaveConnectBtn: string
  mcpImportGhBtn: string
  mcpImportGhTitle: string
  mcpDisconnectBtn: string
  mcpRemoveBtn: string
  mcpRemoveTitle: string
  mcpCustomIntro: string
  mcpCustomEmpty: string
  mcpServerNameLabel: string
  mcpCommandLabel: string
  mcpArgsLabel: string
  mcpCwdLabel: string
  mcpCwdPlaceholder: string
  mcpEnvLabel: string
  mcpSavedEnvHint: (keys: string) => string
  mcpConnectTestBtn: string
  mcpSaveCustomBtn: string
  mcpLoadConnectorsFail: string
  mcpSavedCustomOk: string

  // Batch 3: Steps, Design Options, Owner Ask, Cost Tier
  costTierLabel: string
  costTierFree: string
  costTierPaid: string
  stepsPanelTitle: string
  stepsPanelToggle: string
  stepsEmpty: string
  stepsConfidentialLabel: string
  stepsConfidentialHint: string
  stepsStageLabel: string
  stepsOrchLabel: string
  stepsStoppedTitle: string
  stepsDoneUnverified: string
  stepsPublishBtn: string
  stepsDesignBtn: string
  stepsPublishPrivateOnly: string
  stepsSecretBlocked: (count: number) => string
  stepsUnscanned: (files: string) => string
  stepsPublishOk: (url: string) => string
  stepsPublishConfirmBtn: string
  stepsPublishCancelBtn: string
  stepsPublishPreviewMeta: (repo: string, count: number) => string
  stepsPublishExistingOrigin: (url: string) => string
  stepsPublishReplaceOrigin: string
  designTitle: string
  designSub: string
  designPickBtn: (idx: number) => string
  designSkipBtn: string
  designDestLocal: string
  designDestGithub: string
  designChosenNote: (name: string) => string
  ownerAskTitle: string
  ownerAskSub: string
  ownerAskResetHint: (ts: string) => string
  ownerAskWaitBtn: string
  ownerAskFreeBtn: string
  ownerAskStopBtn: string
}

const AR: UiStrings = {
  otherLangShort: 'EN',
  toggleLangTitle: 'Switch to English (LTR)',
  welcomeTitle: 'اختار لغة الواجهة · Choose Interface Language',
  welcomeSub: 'بتقدر تغيّر اللغة بأي وقت من الإعدادات أو الشريط الجانبي.',
  welcomeArSub: 'من اليمين لليسار (RTL)',
  welcomeEnSub: 'Left to right (LTR)',
  close: 'سكّر',
  cancel: 'إلغاء',
  save: 'حفظ',
  delete: 'حذف',
  edit: 'تعديل',
  enabled: 'شغّال',
  disabled: 'موقوف',
  on: 'شغّال',
  off: 'موقوف',
  saveSync: 'احفظ وزامن',
  saving: 'عم يحفظ...',
  confirmDeleteSession: (files) =>
    deleteChatMessage(files, {
      ask: 'أكيد بدك تحذف هي المحادثة؟',
      count: (n) => `⚠️ معها رح تنمسح نهائياً الملفات يلي انعملت فيها (${n})، وما بتروح لسلة المحذوفات:`,
      more: (n) => `و${n} غيرها`,
      unknown: '⚠️ ما قدرت اقرأ ملفاتها. إذا انعمل فيها ملفات، رح تنمسح نهائياً معها.',
      hint: 'إذا بتلزمك، الغي وانسخها لمكان تاني أول.'
    }),
  confirmRemoveProject: 'أكيد بدك تشيل هالمشروع من القائمة؟ (الملفات ما بتنحذف)',
  confirmDeleteServer: 'أكيد بدك تحذف هاد السيرفر؟',
  confirmUnsavedClose: 'في تعديلات ما انحفظت — متأكد بدك تسكّر؟',
  confirmDeleteSkill: 'أكيد بدك تحذف هي السكيل؟',

  newChat: 'محادثة جديدة',
  projects: 'المشاريع',
  generalChats: 'محادثات عادية (بدون مجلد)',
  allChats: 'كل المحادثات',
  searchChats: 'دوّر بالمحادثات...',
  noSessions: 'لسا ما في محادثات هون',
  noMatchingSessions: 'ما لقينا نتائج مطابقة',
  runningInBg: 'عم يشتغل بالخلفية',
  deleteSessionTitle: 'احذف المحادثة',
  memory: 'الذاكرة',
  skills: 'السكيلز',
  connectors: 'الموصلات',
  providers: 'المزوّدين',

  connected: 'متصل',
  disconnected: 'مفصول',
  themeToLight: 'حوّل للثيم الفاتح',
  themeToDark: 'حوّل للثيم الغامق',
  addProject: 'ضيف مجلد مشروع',
  removeProject: 'شيل من القائمة (ما بيحذف الملفات)',
  detachFolder: 'افصل المجلد (حوّل لمحادثة عادية)',
  attachFolder: 'اربط مجلد مشروع بهالمحادثة',
  restartHarness: 'شغّل المحرّك من جديد',
  exportMd: 'صدّر المحادثة كـ Markdown (.md)',
  permTitle: 'سياسة الموافقة على الأوامر الحساسة',
  permSmart: '🛡️ موافقة ذكية',
  permStrict: '🔒 موافقة صارمة',
  permAuto: '⚡ سماح تلقائي',
  mcpPopoverTitle: 'الموصلات وسيرفرات MCP الشغّالة (بتنحفظ لحالها):',
  defaultSessionTitle: 'محادثة جديدة',
  userLabel: 'إنت',

  send: 'ابعت',
  sendInbox: 'ابعت وسط الشغل',
  stop: 'وقّف',
  stopTitle: 'وقّف المهمة',
  composerPlaceholder: 'شو بدك نساوي؟ اكتب طلبك أو الصق صورة بـ Ctrl+V (Enter للإرسال، Shift+Enter لسطر جديد)',
  composerRunningPlaceholder: 'المهمة شغّالة — اكتب تعليمات زيادة لتنبعت وسط الشغل...',
  emptyNoProviderTitle: 'أهلاً فيك بـ Alto',
  emptyNoProviderSub: 'مساحة شغل نظيفة بذاكرة معزولة لكل مشروع واختيار مباشر للأوركستريتور والموديل.',
  emptyNoProviderBtn: 'ضيف مزوّد ذكاء اصطناعي لتبلّش',
  emptyReadyTitle: 'جاهزين نشتغل',
  emptyReadySub: 'اختار مشروع من القائمة أو بلّش دغري، وحدّد الموديل والأوركستريتور من الشريط تحت.',
  inboxBadge: '↪ رسالة وسط الشغل (Inbox)',
  runningStatus: 'عم يشتغل...',
  failedStatus: 'فشل',
  okStatus: 'نجح',
  longCmdWarn: (len) => `⚠️ أمر طويل (${len} حرف) — انزل لتحت وشوفه كلو قبل ما توافق.`,
  allowOnce: 'اسمح مرة وحدة',
  allowSession: '✔ اسمح لهالأمر بالجلسة',
  allowToolSession: '✔✔ اسمح لكل أوامر هالأداة بالجلسة',
  deny: 'رفض',
  copyMsg: 'نسخ',
  copiedMsg: 'تم النسخ',
  forkFromHere: 'فرّع من هون (Fork)',
  forkCreatedNote: 'انعمل فرع جديد للمحادثة لهي النقطة.',
  cliProxyClosedBadge: 'بروكسي مسكّر',
  continueBtn: 'كمّل من وين وقفت',
  continuePrompt: 'كمل من وين وقفت، تأكد من آخر خطوة وكمّل المهمة للآخر.',
  fileModifiedOne: 'ملف تعدّل',
  fileModifiedMany: 'ملفات تعدّلوا',
  showDiff: 'فرجيني الفروقات',
  hideDiff: 'خبّي الفروقات',
  undo: 'رجّع التعديلات',
  undone: 'رجعناهم',
  openFile: 'افتح الملف',
  openFolder: 'افتح المجلد',
  newFileTag: ' (جديد)',
  removeAttachment: 'شيل المرفق',
  attachTitle: 'ارفق صورة، فيديو، صوت، PDF، Word/Excel/PowerPoint، أو كود',
  voiceTitle: 'حكي بصوتك عبر Google Gemini (بدون صوت ويندوز)',
  voiceUnsupported: 'التسجيل الصوتي مو مدعوم هون.',
  voiceTooShort: 'التسجيل كتير قصير.',
  voiceTranscribing: 'عم يفرّغ الصوت عبر Google Gemini...',
  voiceDone: (model) => `انفرّغ الصوت (${model})`,
  voiceReadFail: 'ما قدرنا نقرأ التسجيل الصوتي.',
  voiceMicFail: (err) => `ما قدرنا نوصل للمايكروفون: ${err}`,
  fileTooLarge45: (name) => `الملف "${name}" أكبر من الحد المسموح (45MB).`,
  largeTextWarn: (name) => `الملف النصي "${name}" أكبر من 250KB — ارتفع كمرفق على القرص بدل ما ينقصّ.`,
  uploadingFile: (name) => `عم يرفع "${name}"...`,
  attachedFileOk: (name, kb) => `انرفق "${name}" (${kb} KB)`,
  uploadFail: (err) => `فشل رفع الملف: ${err}`,
  undoSuccess: (count) => `↩ رجّعنا ${count} ملف متل ما كانوا`,
  undoConfirmModified: (files) => `هي الملفات تعدّلت بإيدك بعد ما الأداة كتبتها:\n${files}\n\nأكيد بدك تستبدلها وترجّع النسخة القديمة؟`,
  undoNotRestored: (files) => `هالملفات ما فينا نرجّعها، لأن نسختها القديمة مو محفوظة عند Alto: ${files}`,
  unsavedFiles: (count) => `${count} ملف تغيّر وما فينا نرجّعو`,
  abortedMsg: '⏹ وقّفنا المهمة.',
  planExecLabel: 'خطة ← تنفيذ',
  autoModeLabel: 'تلقائي',
  manualModeLabel: 'يدوي',
  stepOne: 'خطوة',
  stepMany: 'خطوات',
  storageHint: 'التخزين: Append-Only JSONL + ذاكرة معزولة لكل مشروع',
  toolsHint: (base, skills, mcp) =>
    `الأدوات: ${base} أساسية${skills > 0 ? ` + سكيلز (${skills})` : ''}${mcp > 0 ? ` + MCP (${mcp})` : ''}`,
  slashPlanLabel: 'خطة ← تنفيذ',
  slashPlanDesc: 'تخطيط مرتب وبعدين تنفيذ تلقائي',
  slashPlanTpl: 'خطط وبعدين نفّذ: ',
  slashFixLabel: 'صلّح خطأ',
  slashFixDesc: 'تشخيص سبب المشكلة وإصلاحها مع فحص',
  slashFixTpl: 'شخّص وصلّح المشكلة التالية وتأكد بالاختبارات: ',
  slashReviewLabel: 'راجع الكود',
  slashReviewDesc: 'فحص الجودة والأمان بالمشروع',
  slashReviewTpl: 'راجع الكود بالمشروع الحالي وقلّي إذا في أخطاء أو مشاكل أمان مع الأدلة.',
  slashSkillsLabel: 'السكيلز',
  slashSkillsDesc: 'افتح مكتبة السكيلز',
  slashMemoryLabel: 'الذاكرة',
  slashMemoryDesc: 'افتح إدارة الذاكرة المعزولة',
  slashClearLabel: 'محادثة جديدة',
  slashClearDesc: 'بلّش جلسة جديدة نظيفة',

  noteStarting: 'عم يبلّش...',
  noteRestarting: 'عم يشغّل محرّك Harness من جديد...',
  noteRestartFail: (err) => `فشل إعادة التشغيل: ${err}`,
  noteAddProjectFail: (err) => `ما قدرنا نضيف المشروع: ${err}`,
  noteSendFail: (err) => `ما قدرنا نبعت الرسالة: ${err}`,
  noteAborted: 'وقّفناها.',
  noteStepBlocked: (title, reason, resetsAt) => {
    if (reason === 'no_model_at_grade') {
      return `الخطوة «${title}» ناطرة: ما في نموذج مدفوع متاح هلأ.${resetsAt ? ` أول واحد بيرجع: ${resetsAt}.` : ''} شغلك محفوظ، وفيك تكمّل بعدها.`
    }
    const why = { grade_4_failed: 'أقوى نموذج جرّبها وما نجح الفحص', too_many_failures: 'فشلت أكتر من مرة' }[reason] ?? reason
    return `الخطوة «${title}» وقفت وبدها قرارك (${why}).`
  },
  noteInboxQueued: 'وصلت رسالتك ورح تنضاف بأول الخطوة الجاية...',
  noteInboxClaimed: 'انضافت رسالتك وسط الشغل',
  noteAborting: 'عم يوقّف المهمة والعمليات...',
  noteCompacted: 'انضغط السياق تلقائياً ليضل الشغل سريع ونظيف',
  noteWaitingApproval: (tool) => `🛡️ ناطر موافقتك على: ${tool}`,
  waitingApprovalHint: 'بانتظار موافقتك',
  noteToolRunning: (name) => `أداة: ${name}`,
  noteToolError: (name) => `خطأ بـ ${name}`,
  noteToolDone: (name, ms) => `خلصت ${name} (${ms}ms)`,
  noteRetry: (attempt, model, code) => `عم يعيد المحاولة (${attempt}) على ${model} — ${code}`,
  noteFallback: (from, to) => `انتقلنا لاحتياطي: ${from} ← ${to}`,
  noteRouting: (intent, model, poolSize) => `⚡ ${intent} ← ${model} (من ${poolSize} مرشح)`,
  noteCatalogRefreshed: (count) => `تحدّثت قائمة النماذج من كل المنصات (${count} موديل جاهز)`,
  noteCatalogFail: (err) => `ما قدرنا نحدّث النماذج: ${err}`,
  notifDoneTitle: 'Alto — خلّصت المهمة',
  notifFailTitle: 'Alto — صار خطأ بالمهمة',
  notifApprovalTitle: 'Alto — ناطر موافقتك',
  seeAttachmentsPrompt: 'شوف المرفقات.',

  noProviderShort: 'ما في مزوّد',
  chooseModel: 'اختار موديل',
  autoShort: 'تلقائي',
  pickerTriggerTitle: 'اختار الموديل والأوركستريتور ومستوى الجهد',
  modelsCount: (n) => `الموديلات (${n})`,
  personalAccountBadge: 'حساب شخصي',
  apiKeyBadge: 'مفتاح API',
  freeOnlyBadge: 'مجاني بس',
  apiKeyFreeBadge: 'مفتاحك',
  accountBadge: 'حساب',
  chooseOrchModel: 'اختار موديل الأوركستريتور / المخطّط',
  autoSmartBest: '⚡ تلقائي ذكي (أفضل موديل)',
  planExecute: '🧠 خطة ← تنفيذ (Plan → Execute)',
  effort: 'الجهد (Effort)',
  searchModels: 'دوّر بالنماذج...',
  refreshModelsTitle: 'حدّث قائمة النماذج بأحدث الإصدارات من كل المنصات',

  settingsTitle: 'إعدادات المزوّدين والموديلات',
  uiLanguage: 'لغة الواجهة (Language)',
  personalAccountsSub: 'بيستعمل الأدوات الرسمية المثبّتة على جهازك (بدون نسخ Cookies أو مفاتيح). سجّل دخولك مرة وحدة وبعدين ضيف المحرّك.',
  refreshStatus: 'حدّث الحالة',
  loginBtn: 'سجّل دخول',
  cliNotInstalled: 'مو مثبّت',
  cliConnected: 'متصل',
  cliNeedsLogin: 'بدو دخول',
  cliAlreadyAdded: (label) => `"${label}" موجود أصلاً بقائمتك وحدّدناه كأساسي.`,
  cliAddedMsg: (label) => `انضاف "${label}". اكبس «احفظ وزامن» ليتفعّل.`,
  notes: 'النوتس',
  notesPlaceholder: 'اكتب فكرة أو تعديل بدك تعملو...',
  notesAdd: 'ضيف',
  notesEmpty: 'ما في نوتس. اكتب أول فكرة.',
  notesUndo: 'رجّع آخر وحدة علّمت عليها',
  contextTitle: (percent) => `المحادثة ممتلية ${percent}%. اكبس لتضغطها.`,
  contextConfirm: (percent) => `المحادثة ممتلية ${percent}%. رح يتلخّص القديم منها ويضل آخر الكلام متل ما هو. وإذا إلها مشروع، بيتلخّص المشروع كلو (ملفاتو ومحادثاتو) وبينحفظ بذاكرتو، فأي محادثة جديدة بتفهمو دغري. كل محادثاتك بتضل ظاهرة إلك. نضغط؟`,
  contextBusy: 'عم يلخّص...',
  backupTab: 'نسخة احتياطية',
  backupIntro: 'ملف واحد فيه كل شي إلك: المفاتيح، أدوات MCP، الذاكرة، السكيلز، النوتس، المحادثات وملفاتها. احفظو برّا الجهاز، ورجّعو بعد الفورمات أو على جهاز تاني.',
  backupPassword: 'كلمة سر للملف (8 أحرف أو أكتر)',
  backupPasswordNote: 'الملف فيه مفاتيحك، فهو مقفول بهالكلمة. إذا نسيتها ما في طريقة تفتحو. ومجلدات مشاريعك ما بتنحفظ فيه، انسخها لحالها.',
  backupExport: 'صدّر',
  backupImport: 'استورد',
  backupConfirmImport: 'رح تتبدّل كل بيانات Alto الحالية بالنسخة، ورح توقف المحادثات الشغّالة. البيانات الحالية بتنحط بمجلد جنبها وما بتنمسح. نكمّل؟',
  backupExported: (path) => `انحفظت النسخة: ${path}`,
  backupImported: (path) => `رجعت بياناتك. البيانات القديمة صارت هون: ${path}`,
  providersTab: 'المزوّدين',
  capTab: 'فرز النماذج',
  modelListTab: 'قائمة النماذج',
  modelPickTab: 'اختيار لكل شغلة',
  modelSource: (date) => `العلامات من Artificial Analysis عبر OpenRouter، والأعلى أقوى. الأسعار تقريبية.${date ? ` آخر تحديث: ${date}` : ''}`,
  modelNoScores: 'ما قدرنا نجيب العلامات هلأ. تأكد من النت واكبس «حدّث».',
  modelRefresh: 'حدّث',
  modelLoading: 'عم يحدّث...',
  modelEmpty: 'ما في نماذج بهالفلتر.',
  modelSortLabel: 'رتّب حسب:',
  modelSorts: { strength: 'القوة', coding: 'البرمجة', price: 'السعر' },
  modelFilterLabel: 'اعرض:',
  modelFilters: { all: 'الكل', account: 'حسابي', paid_key: 'مدفوع', free: 'مجاني' },
  modelTools: 'أدوات',
  modelNoTools: 'بلا أدوات',
  modelUnknown: 'ميزاتو مو معروفة',
  modelReads: { image: 'صور', audio: 'صوت', video: 'فيديو', file: 'ملفات' },
  modelMakes: { image: 'بيولّد صور', speech: 'بيولّد صوت', video: 'بيولّد فيديو' },
  modelPriceIn: 'المليون داخل',
  modelPriceOut: 'طالع',
  modelContext: (size) => `محادثة لحد ${size}`,
  modelStrength: (score) => `القوة ${score}`,
  modelMakersTitle: (count) => `توليد صور وصوت وفيديو (${count}) · ما إلها علامة قوة عامة`,
  modelUnratedTitle: (count) => `بلا تقييم (${count})`,
  capIntro: 'نماذجك مفروزة حسب شو بتعرف تعمل. «تلقائي» يعني Alto بيختار. وإذا اخترت نموذج، الشغلة بتروح إلو حصراً، وإذا فشل بيقلك السبب وما بيجرّب مفتاح تاني.',
  capLoading: 'عم يفرز نماذجك...',
  capAuto: 'تلقائي',
  capFree: 'مجاني',
  capPaid: 'مدفوع',
  capEmpty: 'ما في بمفاتيحك نموذج بيقدر Alto يستعملو لهالشغلة.',
  capMissing: (model) => `النموذج اللي اخترتو (${model}) مش متاح هلأ. اختار غيرو أو رجّعو تلقائي.`,
  capNames: {
    image: 'توليد الصور',
    speech: 'تحويل النص لصوت',
    video: 'توليد الفيديو',
    music: 'توليد الموسيقى',
    audio: 'سماع الصوت',
    vision: 'قراءة ملفات الصور والفيديو',
    documents: 'المستندات (Word · PDF · Excel)'
  },
  capDescriptions: {
    image: 'صور ولوغوهات وبوسترات.',
    speech: 'قراءة نص بصوت.',
    video: 'مقاطع من 3 لـ 15 ثانية. بدها مفتاح Gemini مدفوع، حوالي $0.07 للثانية.',
    music: 'أغاني كاملة لحد 5 دقايق، مع غناء أو بلا. بدها مفتاح Gemini مدفوع، حوالي $0.10 للأغنية.',
    audio: 'تفريغ الملفات الصوتية والمايكروفون.',
    vision: 'ملفات على جهازك. الصورة الملصوقة بالمحادثة بيقراها نموذج المحادثة نفسو. الفيديو بيقراه Gemini بس.',
    documents: 'النموذج اللي بيكتب المستند وبيستعمل أدوات Alto.'
  },
  googleVoiceTitle: 'صوت Google المجاني (بدل صوت ويندوز):',
  googleVoiceDesc: 'ضيف مزوّد Gemini بمفتاح مجاني من Google AI Studio ليشتغل المايكروفون 🎤 بدقة عالية للعربي والإنجليزي.',
  googleFreeKeyBtn: 'مفتاح مجاني',
  addApiProviderHint: 'أو ضيف مزوّد بمفتاح API (أساسي + احتياطي). المفاتيح بتتشفّر على جهازك وما بتتطلع برا.',
  pickProviderToStart: 'اختار مزوّد من فوق لتبلّش.',
  primaryRadioTitle: 'المزوّد الأساسي',
  primaryBadge: 'أساسي',
  moveUp: 'طلّع لفوق',
  moveDown: 'نزّل لتحت',
  nameLabel: 'الاسم',
  geminiApiCardNote: 'هاد القسم بيستعمل مفتاح Gemini API (بيسحب كل النماذج المفعّلة على مفتاحك تلقائياً).',
  modelVersionsNote: 'بيسحب أحدث الإصدارات بس مع رقم الإصدار الحقيقي لكل موديل.',
  paidLabel: 'مدفوع',
  allLabel: 'الكل',
  chooseFromModels: (n) => `اختار من ${n} موديل جاهز...`,
  customBaseUrlPlaceholder: 'https://api.groq.com/openai/v1 (أي مزوّد OpenAI-compatible)',
  clearKey: 'امسح المفتاح',
  keepKeyPlaceholder: 'اتركه فاضي ليضل المفتاح المحفوظ متل ما هو',
  autoPoolLabel: 'تدوير تلقائي للموديلات المجانية (Auto Pool)',
  orchRoleLabel: 'دوره بالأوركستريتور:',
  roleAuto: 'تلقائي (الكل)',
  roleFast: 'سريع للدردشة',
  roleCoding: 'برمجة وأدوات',
  rolePlanning: 'تخطيط وتفكير',
  testingBtn: 'عم يفحص...',
  testConnBtn: 'افحص الاتصال',
  fetchingModelsBtn: 'عم يسحب...',
  fetchModelsBtn: 'اسحب الموديلات',
  noModelsFound: 'ما لقينا موديلات.',
  connOk: (ms) => `متصل (${ms}ms)`,
  connFail: 'فشل الاتصال',
  savedSynced: 'انحفظ وتزامن مع محرّك Harness تمام!',
  saveFail: (err) => `فشل الحفظ: ${err}`,

  memoryTitle: 'الذاكرة التفاعلية المعزولة (Scoped Memory)',
  memoryAutoLearnTitle: 'التعلّم التلقائي (Auto-Learn)',
  memoryAutoLearnDesc: 'بيتعلم تفضيلاتك وقواعد كل مشروع لحاله بعد المحادثات وبيحفظها بدون تكرار أو أسرار.',
  memoryAutoBadge: '✨ تلقائي',
  memoryProjectTab: 'ذاكرة هالمشروع',
  memoryGlobalTab: 'الذاكرة العامة',
  memoryNoProjectErr: 'اختار مجلد مشروع أول شي لتحفظ ذاكرة إله.',
  memoryNoProjectBanner: 'لسا ما اخترت مشروع. اختار مجلد مشروع من القائمة الجانبية لتشوف أو تضيف ذاكرة معزولة إله.',
  memoryProjectPlaceholder: 'مثال: هالمشروع بيستعمل PostgreSQL مع Prisma ولازم نشغّل npm test قبل الحفظ...',
  memoryGlobalPlaceholder: 'مثال: جاوب دايماً بالشامي المختصر واستعمل TypeScript صارم...',
  memorySaveProject: 'احفظ بذاكرة المشروع',
  memorySaveGlobal: 'احفظ بالذاكرة العامة',
  memoryEmpty: 'ما في شي محفوظ بهالقسم لسا.',
  memoryToolHint: 'الموديل كمان بيقدر يستعمل أدوات memory_save / memory_list / memory_delete لحاله.',

  skillsTitle: 'مكتبة السكيلز (Lazy Skills · SKILL.md)',
  githubImportPlaceholder: 'رابط GitHub لمستودع أو مجلد أو ملف SKILL.md (مثال: https://github.com/owner/repo)',
  githubImportBtn: 'حمّل من GitHub',
  githubImporting: 'عم يحمّل...',
  skillsTabLocal: 'سكيلزك والمشروع',
  skillsTabStarter: 'باقة البداية',
  skillsTabExternal: 'استورد من جهازك',
  skillsLazyNote: 'تحميل كسول (Progressive Disclosure): بينبعت للموديل فهرس سطر واحد بس للسكيلز الشغّالة، وما بيقرأ نص SKILL.md الكامل عبر skill_read إلا وقت الحاجة أو بس تكتب /اسم-السكيل.',
  skillNewBtn: 'سكيل جديدة',
  skillImportFolderBtn: 'استورد مجلد',
  skillUploadBtn: 'ارفع ملف SKILL.md',
  skillAiIdeaPlaceholder: 'اكتب فكرة السكيل بالعربي أو الإنجليزي والذكاء الاصطناعي بيكتبها لحاله...',
  skillGeneratingBtn: 'عم يولّد...',
  skillGenerateBtn: 'توليد ذكي',
  skillNameLabel: 'الاسم',
  skillNamePlaceholder: 'مثال: كاتب تقارير المبيعات',
  skillSlugLabel: 'المعرّف (Slash slug)',
  skillDescLabel: 'إيمتى بتُستخدم؟ (Description — سطر بيظهر للموديل)',
  skillDescPlaceholder: 'استعملها وقت نطلب تجهيز أو تلخيص تقارير المبيعات...',
  skillBodyLabel: 'تعليمات السكيل (Markdown Body)',
  skillSaveEnableBtn: 'احفظ وفعّل',
  skillsLocalEmpty: 'ما في سكيلز خاصة لسا — اعمل سكيل جديدة أو ارفع SKILL.md أو استورد من جهازك.',
  skillsExternalSearch: 'دوّر جوا سكيلز Claude وGemini وAgents على جهازك...',
  skillsExternalScanning: 'عم يفحص ~/.claude/skills و ~/.gemini/skills و ~/.agents/skills...',
  skillsExternalEmpty: 'ما لقينا نتائج مطابقة.',
  skillsImportedBtn: 'مستوردة ✓',
  skillsImportEnableBtn: 'استورد وفعّل',
  skillWorkingBtn: 'عم يشتغل...',
  skillPreviewTitle: 'شوف التعليمات',
  skillDeleteTitle: 'احذف السكيل',
  skillScanFail: 'ما قدرنا نفحص مجلدات السكيلز على جهازك.',
  skillDeleted: (name) => `انحذفت السكيل "${name}".`,
  skillGeneratedOk: 'انكتبت المسودة بالذكاء الاصطناعي — راجعها وبعدين اكبس حفظ.',
  skillGenerateFail: (err) => `فشل التوليد: ${err}`,
  skillSavedOk: (name, slug) => `انحفظت وتفعّلت "${name}" (ناديها بـ /${slug}).`,
  skillSaveFail: (err) => `فشل الحفظ: ${err}`,
  skillImportedCount: (n, skipped) => `انستوردت وتفعّلت ${n} سكيل${skipped > 0 ? ` (تخطّينا ${skipped})` : ''}.`,
  skillNoSkillMd: 'ما لقينا ملف SKILL.md جوا المجلد يلي اخترته.',
  skillImportFail: (err) => `فشل الاستيراد: ${err}`,
  skillUploadedOk: (name, slug) => `انرفعت وتفعّلت "${name}" (/${slug}).`,
  skillUploadFail: (err) => `فشل رفع الملف: ${err}`,
  skillImportedExtOk: (name, slug) => `انستوردت وتفعّلت "${name}" (/${slug}).`,
  skillGithubOk: (n, repo, branch, skipped, reviewRequired) =>
    `تحمّلت ${n} سكيل من ${repo} (${branch})${skipped > 0 ? ` — تخطّينا ${skipped}` : ''}${reviewRequired ? ' (موقوفة مؤقتاً لحتى تراجعها وتفعّلها)' : ''}.`,
  skillGithubFail: (err) => `فشل التحميل من GitHub: ${err}`,

  mcpTitle: 'الموصلات الجاهزة وسيرفرات MCP',
  mcpTabConnectors: 'الموصلات الجاهزة',
  mcpTabCustom: 'سيرفرات MCP مخصصة',
  mcpConnectorsIntro: 'فعّل الموصلات الرسمية بكبسة وحدة لتشتغل دغري جوا المحادثة عبر محرّك Lazy MCP (ما بتشتغل ولا بتاخد من سياق الموديل إلا وقت تفعّلها).',
  mcpConnectorsScanning: 'عم يفحص الموصلات والأدوات المثبّتة على جهازك...',
  mcpConnectedTools: (n) => `متصل · ${n} أداة`,
  mcpConnecting: 'عم يتصل...',
  mcpConnError: 'خطأ بالاتصال',
  mcpConfiguredLazy: 'جاهز (كسول)',
  mcpNotInstalled: 'مو مثبّت',
  mcpRuntimeReady: 'جاهز',
  mcpRuntimeMissing: 'مو مثبّت',
  mcpGoogleReady: 'حساب Google جاهز:',
  mcpInChat: 'شغّال بالمحادثة',
  mcpSetupBtn: 'إعداد',
  mcpSavedLabel: '(محفوظ)',
  mcpKeepSavedPlaceholder: 'اتركه فاضي ليضل المحفوظ متل ما هو',
  mcpAutoDetected: '(انلقط تلقائياً)',
  mcpAdvancedOauth: '⚙️ إعدادات OAuth متقدمة (اختياري)',
  mcpConnectingBtn: 'عم يتصل...',
  mcpRecheckBtn: 'ارجع افحص',
  mcpOneClickBtn: 'وصّل بكبسة وحدة',
  mcpSaveConnectBtn: 'احفظ ووصّل',
  mcpImportGhBtn: 'استورد من GitHub CLI (gh) ووصّل',
  mcpImportGhTitle: 'بيستعمل جلستك الرسمية المسجّلة بأداة GitHub CLI (gh)',
  mcpDisconnectBtn: 'افصل',
  mcpRemoveBtn: 'شيل',
  mcpRemoveTitle: 'شيل الموصل ووقّفه',
  mcpCustomIntro: 'ضيف أي سيرفر stdio MCP خارجي بدك ياه. السيرفرات هون ما بتشتغل لحالها إلا لما تفعّلها من زر الموصلات فوق.',
  mcpCustomEmpty: 'ما في سيرفرات MCP مخصصة لسا — بتقدر تضيف واحد من القوالب فوق.',
  mcpServerNameLabel: 'الاسم',
  mcpCommandLabel: 'الأمر (Command)',
  mcpArgsLabel: 'المعاملات (Args)',
  mcpCwdLabel: 'مجلد الشغل (اختياري)',
  mcpCwdPlaceholder: 'اتركه فاضي للافتراضي',
  mcpEnvLabel: 'متغيرات البيئة KEY=VALUE',
  mcpSavedEnvHint: (keys) => `(محفوظ: ${keys})`,
  mcpConnectTestBtn: 'وصّل وافحص',
  mcpSaveCustomBtn: 'احفظ السيرفرات المخصصة',
  mcpLoadConnectorsFail: 'ما قدرنا نحمّل قائمة الموصلات الجاهزة.',
  mcpSavedCustomOk: 'انحفظت سيرفرات MCP المخصصة (مع الإبقاء على الموصلات الجاهزة).',

  costTierLabel: 'نوع المفتاح',
  costTierFree: 'مجاني (Free Tier)',
  costTierPaid: 'مدفوع (Paid Key)',
  stepsPanelTitle: 'دفتر المشروع والخطوات',
  stepsPanelToggle: 'الخطوات',
  stepsEmpty: 'ما في خطوات مسجّلة لهالمشروع بعد. بس تبلّش مهمة كبيرة بتنكتب هون تلقائياً.',
  stepsConfidentialLabel: 'مشروع سرّي (مدفوع بس)',
  stepsConfidentialHint: 'بيمنع كل الموديلات المجانية (بما فيها NVIDIA NIM) عن هالمشروع.',
  stepsStageLabel: 'المرحلة',
  stepsOrchLabel: 'الأوركستريتور',
  stepsStoppedTitle: 'وين وقف الشغل',
  stepsDoneUnverified: 'خلص وما انفحص',
  stepsPublishBtn: 'نشر خاص على GitHub',
  stepsDesignBtn: 'اقترح 3 تصاميم',
  stepsPublishPrivateOnly: 'النشر بيكون خاص (Private) تلقائياً وبيفحص الأسرار قبل الرفع.',
  stepsSecretBlocked: (count) => `انحجب النشر: لقينا ${count} سر/مفتاح محتمل جوا الملفات.`,
  stepsUnscanned: (files) => `انحجب النشر: هالملفات ما قدرنا نفحصها: ${files}`,
  stepsPublishOk: (url) => `انرفع المشروع بشكل خاص: ${url}`,
  stepsPublishConfirmBtn: 'أكّد الرفع',
  stepsPublishCancelBtn: 'إلغاء',
  stepsPublishPreviewMeta: (repo, count) => `المستودع: ${repo} · ${count} ملف`,
  stepsPublishExistingOrigin: (url) => `في origin موجود مسبقاً: ${url}`,
  stepsPublishReplaceOrigin: 'موافق نستبدل الـ origin الموجود',
  designTitle: 'اختار شكل التصميم قبل ما نبلّش',
  designSub: 'عملنالك 3 خيارات HTML نظيفة ومختلفة بدون سكربتات. اختار يلي بيعجبك أو بلّش دغري.',
  designPickBtn: (idx) => `اختار #${idx}`,
  designSkipBtn: 'بلّش دغري',
  designDestLocal: 'محلي عالجهاز',
  designDestGithub: 'GitHub خاص',
  designChosenNote: (name) => `انحفظ اختيار "${name}" بملف DESIGN.md`,
  ownerAskTitle: 'الأوركستريتور المدفوع مو متاح هلأ',
  ownerAskSub: 'البرنامج ما بينزل لموديل مجاني من حالو — قرارك فوق كل شي.',
  ownerAskResetHint: (ts) => `أقرب تجديد متوقّع: ${ts}`,
  ownerAskWaitBtn: 'استنى',
  ownerAskFreeBtn: 'كمّل على أقوى مجاني',
  ownerAskStopBtn: 'وقّف',

  aboutBtn: 'حول Alto والتحديثات',
  updateAvailableBadge: 'تحديث متوفر',
  aboutTitle: 'حول Alto',
  aboutVersion: 'الإصدار الحالي',
  aboutDeveloper: 'المطوّر',
  aboutGithubLabel: 'GitHub',
  aboutEmailLabel: 'البريد الإلكتروني',
  aboutUpdatesTitle: 'التحديثات',
  aboutCheckUpdates: 'افحص التحديثات',
  aboutChecking: 'عم يفحص GitHub...',
  aboutUpToDate: 'أنت على أحدث إصدار ✓',
  aboutNoReleases: 'ما في إصدارات منشورة بعد على GitHub.',
  aboutUpdateFound: (ver) => `في إصدار جديد متوفر: v${ver}`,
  aboutDownloadInstall: 'حمّل وحدّث الآن',
  aboutDownloading: (pct) => `عم يحمّل التحديث... ${pct}%`,
  aboutVerifying: 'عم يتحقق من ملف التثبيت...',
  aboutLaunching: 'عم يشغّل المثبّت...',
  aboutLaunched: 'اشتغل المثبّت — رح يتسكّر Alto هلأ ليكمل التحديث تلقائياً.',
  aboutOpenReleases: 'صفحة الإصدارات على GitHub',
  aboutReleaseNotes: 'شو الجديد بهالإصدار:',
  aboutCheckFailed: (err) => `فشل فحص التحديثات: ${err}`,

  starter1Title: 'بناء واجهة أو صفحة ويب',
  starter1Desc: 'صمّم صفحة هبوط متجاوبة أو واجهة برنامج أنيقة',
  starter1Prompt: 'ابنيلي صفحة هبوط احترافية ومتجاوبة باللغة العربية لمنتج تقني جديد مع تصميم عصري وبطاقات ميزات واضحة.',
  starter2Title: 'مراجعة وإصلاح كود',
  starter2Desc: 'حلّل ملفات المشروع واكتشف الأخطاء وصلّحها',
  starter2Prompt: 'راجع بنية المشروع الحالي وطلّعلي أهم المشاكل البرمجية أو التحسينات المقترحة قبل ما نعدّل شي.',
  starter3Title: 'إنشاء أو تحليل صورة',
  starter3Desc: 'ولّد صورة جديدة أو ارفع صورة لتحليلها',
  starter3Prompt: 'ولّدلي صورة احترافية عصرية لغلاف منتج تقني بخلفية داكنة ولمسات برتقالية هادية.',
  starter4Title: 'تجهيز ملف PDF أو Office',
  starter4Desc: 'اعمّل تقرير Word أو عرض PowerPoint أو جدول Excel',
  starter4Prompt: 'جهّزلي ملف PDF منسّق بالعربي فيه ملخص خطة عمل قصيرة لمشروع برمجي من 4 مراحل.'
}

const EN: UiStrings = {
  otherLangShort: 'ع',
  toggleLangTitle: 'التبديل إلى العربية الشامية (RTL)',
  welcomeTitle: 'Choose Interface Language · اختار لغة الواجهة',
  welcomeSub: 'You can switch the language anytime from Settings or the sidebar.',
  welcomeArSub: 'Right to left (RTL)',
  welcomeEnSub: 'Left to right (LTR)',
  close: 'Close',
  cancel: 'Cancel',
  save: 'Save',
  delete: 'Delete',
  edit: 'Edit',
  enabled: 'Enabled',
  disabled: 'Disabled',
  on: 'ON',
  off: 'OFF',
  saveSync: 'Save & Sync',
  saving: 'Saving...',
  confirmDeleteSession: (files) =>
    deleteChatMessage(files, {
      ask: 'Delete this chat?',
      count: (n) => `⚠️ The files made in it (${n}) are permanently deleted too, not sent to the Recycle Bin:`,
      more: (n) => `and ${n} more`,
      unknown: '⚠️ Its files could not be read. Any files made in it are permanently deleted too.',
      hint: 'To keep them, cancel and copy them somewhere else first.'
    }),
  confirmRemoveProject: 'Remove this project from the list? (Files on disk are kept)',
  confirmDeleteServer: 'Delete this MCP server?',
  confirmUnsavedClose: 'You have unsaved changes — close anyway?',
  confirmDeleteSkill: 'Delete this skill?',

  newChat: 'New Chat',
  projects: 'Projects',
  generalChats: 'General Chats (no folder)',
  allChats: 'All Chats',
  searchChats: 'Search chats...',
  noSessions: 'No chats here yet',
  noMatchingSessions: 'No matching results',
  runningInBg: 'Running in background',
  deleteSessionTitle: 'Delete chat',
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
  permTitle: 'Approval policy for sensitive actions',
  permSmart: '🛡️ Smart Approval',
  permStrict: '🔒 Strict Approval',
  permAuto: '⚡ Auto Allow',
  mcpPopoverTitle: 'Enabled MCP servers (saved automatically):',
  defaultSessionTitle: 'New Chat',
  userLabel: 'User',

  send: 'Send',
  sendInbox: 'Send mid-run',
  stop: 'Stop',
  stopTitle: 'Stop task',
  composerPlaceholder: 'What should we build? Type or paste an image with Ctrl+V (Enter to send, Shift+Enter newline)',
  composerRunningPlaceholder: 'Task running — type extra instructions to inject mid-run (Inbox)...',
  emptyNoProviderTitle: 'Welcome to Alto',
  emptyNoProviderSub: 'A clean workspace with isolated per-project memory and direct orchestrator & model selection.',
  emptyNoProviderBtn: 'Add an AI provider to get started',
  emptyReadyTitle: 'Ready to build',
  emptyReadySub: 'Pick a project from the sidebar or start directly, and choose your model & orchestrator below.',
  inboxBadge: '↪ Mid-run message (Inbox)',
  runningStatus: 'Running...',
  failedStatus: 'Failed',
  okStatus: 'Done',
  longCmdWarn: (len) => `⚠️ Long command (${len} chars) — scroll down to review the full command before approving.`,
  allowOnce: 'Allow once',
  allowSession: '✔ Allow this command',
  allowToolSession: '✔✔ Allow all calls of this tool in session',
  deny: 'Deny',
  copyMsg: 'Copy',
  copiedMsg: 'Copied',
  forkFromHere: 'Fork from here',
  forkCreatedNote: 'Created a new branched chat from this message.',
  cliProxyClosedBadge: 'Proxy closed',
  continueBtn: 'Continue where I left off',
  continuePrompt: 'Continue from where you stopped, verify the last step, and finish the task.',
  fileModifiedOne: 'file modified',
  fileModifiedMany: 'files modified',
  showDiff: 'Show diff',
  hideDiff: 'Hide diff',
  undo: 'Undo',
  undone: 'Reverted',
  openFile: 'Open File',
  openFolder: 'Open Folder',
  newFileTag: ' (new)',
  removeAttachment: 'Remove attachment',
  attachTitle: 'Attach image, video, audio, PDF, Office doc, or code file',
  voiceTitle: 'Voice input via Google Gemini (no Windows Speech)',
  voiceUnsupported: 'Audio recording is not supported here.',
  voiceTooShort: 'Recording is too short.',
  voiceTranscribing: 'Transcribing audio via Google Gemini...',
  voiceDone: (model) => `Transcribed (${model})`,
  voiceReadFail: 'Failed to read audio recording.',
  voiceMicFail: (err) => `Could not access microphone: ${err}`,
  fileTooLarge45: (name) => `"${name}" exceeds the 45 MB limit.`,
  largeTextWarn: (name) => `Text file "${name}" is over 250 KB — uploaded as a disk attachment instead of truncating.`,
  uploadingFile: (name) => `Uploading "${name}"...`,
  attachedFileOk: (name, kb) => `Attached "${name}" (${kb} KB)`,
  uploadFail: (err) => `Upload failed: ${err}`,
  undoSuccess: (count) => `↩ Reverted ${count} file(s)`,
  undoConfirmModified: (files) => `These files were manually edited after the tool wrote them:\n${files}\n\nOverwrite them and restore the previous version?`,
  undoNotRestored: (files) => `These files cannot be brought back, because Alto has no saved copy of how they were: ${files}`,
  unsavedFiles: (count) => `${count} changed file(s) cannot be restored`,
  abortedMsg: '⏹ Task stopped.',
  planExecLabel: 'Plan → Execute',
  autoModeLabel: 'Auto',
  manualModeLabel: 'Manual',
  stepOne: 'step',
  stepMany: 'steps',
  storageHint: 'Storage: Append-Only JSONL + isolated per-project memory',
  toolsHint: (base, skills, mcp) =>
    `Tools: ${base} core${skills > 0 ? ` + skills (${skills})` : ''}${mcp > 0 ? ` + MCP (${mcp})` : ''}`,
  slashPlanLabel: 'Plan → Execute',
  slashPlanDesc: 'Structured plan then automatic execution',
  slashPlanTpl: 'Plan and then execute: ',
  slashFixLabel: 'Fix Bug',
  slashFixDesc: 'Diagnose root cause, fix, and verify with tests',
  slashFixTpl: 'Diagnose and fix the following issue and verify with tests: ',
  slashReviewLabel: 'Review Code',
  slashReviewDesc: 'Check code quality and security in project',
  slashReviewTpl: 'Audit the current project codebase and report bugs or security issues with evidence.',
  slashSkillsLabel: 'Skills',
  slashSkillsDesc: 'Open skills library',
  slashMemoryLabel: 'Memory',
  slashMemoryDesc: 'Open scoped memory manager',
  slashClearLabel: 'New Chat',
  slashClearDesc: 'Start a clean new session',

  noteStarting: 'Starting...',
  noteRestarting: 'Restarting Harness engine...',
  noteRestartFail: (err) => `Restart failed: ${err}`,
  noteAddProjectFail: (err) => `Failed to add project: ${err}`,
  noteSendFail: (err) => `Failed to send message: ${err}`,
  noteAborted: 'Stopped.',
  noteStepBlocked: (title, reason, resetsAt) => {
    if (reason === 'no_model_at_grade') {
      return `Step "${title}" is waiting: no paid model is available right now.${resetsAt ? ` The first one is back: ${resetsAt}.` : ''} Your work is saved, and you can continue then.`
    }
    const why = { grade_4_failed: 'the strongest model tried and the check still failed', too_many_failures: 'it failed several times' }[reason] ?? reason
    return `Step "${title}" is blocked and needs your decision (${why}).`
  },
  noteInboxQueued: 'Message queued — will be injected at the next step...',
  noteInboxClaimed: 'Mid-run message applied',
  noteAborting: 'Stopping task and child processes...',
  noteCompacted: 'Context compacted automatically to stay fast',
  noteWaitingApproval: (tool) => `🛡️ Waiting for approval: ${tool}`,
  waitingApprovalHint: 'Waiting for your approval',
  noteToolRunning: (name) => `Tool: ${name}`,
  noteToolError: (name) => `Error in ${name}`,
  noteToolDone: (name, ms) => `Finished ${name} (${ms}ms)`,
  noteRetry: (attempt, model, code) => `Retrying (${attempt}) on ${model} — ${code}`,
  noteFallback: (from, to) => `Fallback: ${from} → ${to}`,
  noteRouting: (intent, model, poolSize) => `⚡ ${intent} → ${model} (from ${poolSize} candidates)`,
  noteCatalogRefreshed: (count) => `Refreshed model catalog across providers (${count} models)`,
  noteCatalogFail: (err) => `Failed to refresh models: ${err}`,
  notifDoneTitle: 'Alto — Task completed',
  notifFailTitle: 'Alto — Task failed',
  notifApprovalTitle: 'Alto — Approval needed',
  seeAttachmentsPrompt: 'See attachments.',

  noProviderShort: 'No provider',
  chooseModel: 'Choose model',
  autoShort: 'Auto',
  pickerTriggerTitle: 'Choose model, orchestrator, and effort level',
  modelsCount: (n) => `Models (${n})`,
  personalAccountBadge: 'Personal account',
  apiKeyBadge: 'API key',
  freeOnlyBadge: 'Free only',
  apiKeyFreeBadge: 'Your key',
  accountBadge: 'Account',
  chooseOrchModel: 'Choose Orchestrator / Planner model',
  autoSmartBest: '⚡ Smart Auto (best model)',
  planExecute: '🧠 Plan → Execute',
  effort: 'Effort',
  searchModels: 'Search models...',
  refreshModelsTitle: 'Refresh latest models across all providers',

  settingsTitle: 'Providers & Models Settings',
  uiLanguage: 'Interface Language',
  personalAccountsSub: 'Uses official local CLI tools installed on your machine (no cookie/key scraping). Sign in once, then add the engine.',
  refreshStatus: 'Refresh',
  loginBtn: 'Sign in',
  cliNotInstalled: 'Not installed',
  cliConnected: 'Connected',
  cliNeedsLogin: 'Needs login',
  cliAlreadyAdded: (label) => `"${label}" is already in your list and set as primary.`,
  cliAddedMsg: (label) => `Added "${label}". Click "Save & Sync" to enable it.`,
  notes: 'Notes',
  notesPlaceholder: 'Write an idea or a change to make...',
  notesAdd: 'Add',
  notesEmpty: 'No notes yet. Write your first idea.',
  notesUndo: 'Bring back the last one you ticked',
  contextTitle: (percent) => `This chat is ${percent}% full. Press to compact it.`,
  contextConfirm: (percent) => `This chat is ${percent}% full. The older part is summarised and the latest messages stay as they are. If it belongs to a project, the whole project (files and chats) is summarised into its memory, so any new chat understands it at once. You still see all your chats. Compact?`,
  contextBusy: 'Summarising...',
  backupTab: 'Backup',
  backupIntro: 'One file with everything of yours: keys, MCP tools, memory, skills, notes, chats and their files. Keep it off this computer and bring it back after a reinstall or on another one.',
  backupPassword: 'Password for the file (8 characters or more)',
  backupPasswordNote: 'The file holds your keys, so this password locks it. If you forget it, nothing can open the file. Your project folders are not in it; copy them yourself.',
  backupExport: 'Export',
  backupImport: 'Import',
  backupConfirmImport: 'This replaces all current Alto data with the backup and stops running chats. The current data is moved to a folder beside it, not deleted. Continue?',
  backupExported: (path) => `Backup saved: ${path}`,
  backupImported: (path) => `Your data is back. The previous data is now in: ${path}`,
  providersTab: 'Providers',
  capTab: 'Models by ability',
  modelListTab: 'Model list',
  modelPickTab: 'Pick per task',
  modelSource: (date) => `Scores by Artificial Analysis via OpenRouter; higher is stronger. Prices are approximate.${date ? ` Updated: ${date}` : ''}`,
  modelNoScores: 'The scores could not be downloaded. Check your connection and press Refresh.',
  modelRefresh: 'Refresh',
  modelLoading: 'Refreshing...',
  modelEmpty: 'No models match this filter.',
  modelSortLabel: 'Sort by:',
  modelSorts: { strength: 'Strength', coding: 'Coding', price: 'Price' },
  modelFilterLabel: 'Show:',
  modelFilters: { all: 'All', account: 'My account', paid_key: 'Paid', free: 'Free' },
  modelTools: 'Tools',
  modelNoTools: 'No tools',
  modelUnknown: 'Features unknown',
  modelReads: { image: 'Images', audio: 'Audio', video: 'Video', file: 'Files' },
  modelMakes: { image: 'Makes images', speech: 'Makes speech', video: 'Makes video' },
  modelPriceIn: 'Per million in',
  modelPriceOut: 'out',
  modelContext: (size) => `Up to ${size} context`,
  modelStrength: (score) => `Strength ${score}`,
  modelMakersTitle: (count) => `Image, speech and video makers (${count}) · no general score covers them`,
  modelUnratedTitle: (count) => `Not rated (${count})`,
  capIntro: 'Your models, sorted by what they can do. "Auto" lets Alto choose. If you pick a model, that work goes only to it; if it fails you see why, and no other key is tried.',
  capLoading: 'Sorting your models...',
  capAuto: 'Auto',
  capFree: 'free',
  capPaid: 'paid',
  capEmpty: 'None of your keys has a model Alto can use for this.',
  capMissing: (model) => `The model you picked (${model}) is not available now. Pick another or go back to Auto.`,
  capNames: {
    image: 'Create images',
    speech: 'Text to speech',
    video: 'Create video',
    music: 'Create music',
    audio: 'Hear audio',
    vision: 'Read image and video files',
    documents: 'Documents (Word · PDF · Excel)'
  },
  capDescriptions: {
    image: 'Pictures, logos and posters.',
    speech: 'Reads text aloud.',
    video: 'Clips of 3 to 15 seconds. Needs a paid Gemini key, about $0.07 per second.',
    music: 'Full songs up to 5 minutes, sung or instrumental. Needs a paid Gemini key, about $0.10 per song.',
    audio: 'Transcribes audio files and the microphone.',
    vision: 'Files on your computer. A picture pasted into a chat is read by the chat model itself. Only Gemini reads video.',
    documents: 'The model that writes the document using Alto\'s tools.'
  },
  googleVoiceTitle: 'Free Google Voice (replaces Windows Speech):',
  googleVoiceDesc: 'Add Gemini with a free Google AI Studio API key for accurate Arabic & English mic transcription.',
  googleFreeKeyBtn: 'Free Key',
  addApiProviderHint: 'Or add a provider with an API key (primary + optional fallbacks). Keys are encrypted locally.',
  pickProviderToStart: 'Pick a provider above to start.',
  primaryRadioTitle: 'Primary provider',
  primaryBadge: 'Primary',
  moveUp: 'Move up',
  moveDown: 'Move down',
  nameLabel: 'Name',
  geminiApiCardNote: 'Uses a Gemini API key and pulls every model enabled on your key automatically.',
  modelVersionsNote: 'Pulls only the latest releases per family with exact version names.',
  paidLabel: 'Paid',
  allLabel: 'All',
  chooseFromModels: (n) => `Choose from ${n} available models...`,
  customBaseUrlPlaceholder: 'https://api.groq.com/openai/v1 (any OpenAI-compatible endpoint)',
  clearKey: 'Clear Key',
  keepKeyPlaceholder: 'Leave blank to keep saved key',
  autoPoolLabel: 'Auto-rotate free models (Auto Pool)',
  orchRoleLabel: 'Orchestrator role:',
  roleAuto: 'Auto (all)',
  roleFast: 'Fast chat',
  roleCoding: 'Coding & tools',
  rolePlanning: 'Planning & reasoning',
  testingBtn: 'Testing...',
  testConnBtn: 'Test connection',
  fetchingModelsBtn: 'Fetching...',
  fetchModelsBtn: 'Fetch models',
  noModelsFound: 'No models found.',
  connOk: (ms) => `Connected (${ms}ms)`,
  connFail: 'Connection failed',
  savedSynced: 'Saved & synced with Harness successfully.',
  saveFail: (err) => `Save failed: ${err}`,

  memoryTitle: 'Scoped Auto-Learning Memory',
  memoryAutoLearnTitle: 'Automatic Learning (Auto-Learn)',
  memoryAutoLearnDesc: 'Automatically learns lasting preferences and per-project rules without duplicates or secrets.',
  memoryAutoBadge: '✨ Auto',
  memoryProjectTab: 'This Project Memory',
  memoryGlobalTab: 'Global Memory',
  memoryNoProjectErr: 'Select a project folder first to save project-scoped memory.',
  memoryNoProjectBanner: 'No project selected. Pick a project folder from the sidebar to view or add isolated memory.',
  memoryProjectPlaceholder: 'Example: This project uses PostgreSQL + Prisma and runs npm test before saving...',
  memoryGlobalPlaceholder: 'Example: Always reply concisely and use strict TypeScript...',
  memorySaveProject: 'Save to Project Memory',
  memorySaveGlobal: 'Save to Global Memory',
  memoryEmpty: 'No saved memories in this section yet.',
  memoryToolHint: 'The model can also call memory_save / memory_list / memory_delete automatically.',

  skillsTitle: 'Skills Library (Lazy Skills · SKILL.md)',
  githubImportPlaceholder: 'GitHub repo, folder, or SKILL.md URL (e.g. https://github.com/owner/repo)',
  githubImportBtn: 'Import from GitHub',
  githubImporting: 'Importing...',
  skillsTabLocal: 'Your Skills & Project',
  skillsTabStarter: 'Starter Pack',
  skillsTabExternal: 'Import from Machine',
  skillsLazyNote: 'Progressive Disclosure: sends only a one-line index of enabled skills; full SKILL.md is read on demand via skill_read or immediately with /skill-slug.',
  skillNewBtn: 'New Skill',
  skillImportFolderBtn: 'Import Folder',
  skillUploadBtn: 'Upload SKILL.md',
  skillAiIdeaPlaceholder: 'Describe your skill idea and AI will draft it automatically...',
  skillGeneratingBtn: 'Generating...',
  skillGenerateBtn: 'AI Draft',
  skillNameLabel: 'Name',
  skillNamePlaceholder: 'e.g. Sales Report Writer',
  skillSlugLabel: 'Slash slug',
  skillDescLabel: 'When to use (index description shown to the model)',
  skillDescPlaceholder: 'Use when asked to prepare or summarize sales reports...',
  skillBodyLabel: 'Skill Instructions (Markdown Body)',
  skillSaveEnableBtn: 'Save & Enable',
  skillsLocalEmpty: 'No custom skills yet — create one, upload SKILL.md, or import from your machine.',
  skillsExternalSearch: 'Search local Claude, Gemini & Agents skills...',
  skillsExternalScanning: 'Scanning ~/.claude/skills, ~/.gemini/skills & ~/.agents/skills...',
  skillsExternalEmpty: 'No matching skills found.',
  skillsImportedBtn: 'Imported ✓',
  skillsImportEnableBtn: 'Import & Enable',
  skillWorkingBtn: 'Working...',
  skillPreviewTitle: 'Preview instructions',
  skillDeleteTitle: 'Delete skill',
  skillScanFail: 'Failed to scan local skills folders.',
  skillDeleted: (name) => `Deleted skill "${name}".`,
  skillGeneratedOk: 'AI draft ready — review and click Save.',
  skillGenerateFail: (err) => `Generation failed: ${err}`,
  skillSavedOk: (name, slug) => `Saved & enabled "${name}" (invoke with /${slug}).`,
  skillSaveFail: (err) => `Save failed: ${err}`,
  skillImportedCount: (n, skipped) => `Imported & enabled ${n} skill(s)${skipped > 0 ? ` (skipped ${skipped})` : ''}.`,
  skillNoSkillMd: 'No SKILL.md found inside the selected folder.',
  skillImportFail: (err) => `Import failed: ${err}`,
  skillUploadedOk: (name, slug) => `Uploaded & enabled "${name}" (/${slug}).`,
  skillUploadFail: (err) => `Upload failed: ${err}`,
  skillImportedExtOk: (name, slug) => `Imported & enabled "${name}" (/${slug}).`,
  skillGithubOk: (n, repo, branch, skipped, reviewRequired) =>
    `Imported ${n} skill(s) from ${repo} (${branch})${skipped > 0 ? `, skipped ${skipped}` : ''}${reviewRequired ? ' (disabled until reviewed)' : ''}.`,
  skillGithubFail: (err) => `GitHub import failed: ${err}`,

  mcpTitle: 'Built-in Connectors & MCP Servers',
  mcpTabConnectors: 'Built-in Connectors',
  mcpTabCustom: 'Custom MCP Servers',
  mcpConnectorsIntro: 'Enable official connectors in one click via Lazy MCP (zero startup cost or context usage until enabled).',
  mcpConnectorsScanning: 'Checking installed connectors and runtimes...',
  mcpConnectedTools: (n) => `Connected · ${n} tools`,
  mcpConnecting: 'Connecting...',
  mcpConnError: 'Connection error',
  mcpConfiguredLazy: 'Configured (lazy)',
  mcpNotInstalled: 'Not installed',
  mcpRuntimeReady: 'ready',
  mcpRuntimeMissing: 'missing',
  mcpGoogleReady: 'Google account ready:',
  mcpInChat: 'Active in chat',
  mcpSetupBtn: 'Setup',
  mcpSavedLabel: '(saved)',
  mcpKeepSavedPlaceholder: 'Leave blank to keep saved value',
  mcpAutoDetected: '(auto-detected)',
  mcpAdvancedOauth: '⚙️ Advanced OAuth Settings (optional)',
  mcpConnectingBtn: 'Connecting...',
  mcpRecheckBtn: 'Recheck',
  mcpOneClickBtn: 'One-click Connect',
  mcpSaveConnectBtn: 'Save & Connect',
  mcpImportGhBtn: 'Import from GitHub CLI (gh)',
  mcpImportGhTitle: 'Uses your official GitHub CLI (gh) login session',
  mcpDisconnectBtn: 'Disconnect',
  mcpRemoveBtn: 'Remove',
  mcpRemoveTitle: 'Remove and stop connector',
  mcpCustomIntro: 'Add any external stdio MCP server. Servers never auto-start unless enabled from the Connectors button in the top bar.',
  mcpCustomEmpty: 'No custom MCP servers yet — add one from the templates above.',
  mcpServerNameLabel: 'Name',
  mcpCommandLabel: 'Command',
  mcpArgsLabel: 'Args',
  mcpCwdLabel: 'Working dir (optional)',
  mcpCwdPlaceholder: 'Leave blank for default',
  mcpEnvLabel: 'Env vars KEY=VALUE',
  mcpSavedEnvHint: (keys) => `(saved: ${keys})`,
  mcpConnectTestBtn: 'Connect & Test',
  mcpSaveCustomBtn: 'Save Custom Servers',
  mcpLoadConnectorsFail: 'Failed to load built-in connectors.',
  mcpSavedCustomOk: 'Custom MCP servers saved (built-in connectors preserved).',

  costTierLabel: 'Key tier',
  costTierFree: 'Free Tier',
  costTierPaid: 'Paid Key',
  stepsPanelTitle: 'Project Notebook & Steps',
  stepsPanelToggle: 'Steps',
  stepsEmpty: 'No steps recorded for this project yet. Larger builds will populate this notebook automatically.',
  stepsConfidentialLabel: 'Confidential (paid only)',
  stepsConfidentialHint: 'Blocks all free models (including NVIDIA NIM) for this project.',
  stepsStageLabel: 'Stage',
  stepsOrchLabel: 'Orchestrator',
  stepsStoppedTitle: 'Stopped At',
  stepsDoneUnverified: 'Done (unverified)',
  stepsPublishBtn: 'Publish private to GitHub',
  stepsDesignBtn: 'Suggest 3 designs',
  stepsPublishPrivateOnly: 'Always defaults to Private and runs a secret scan before pushing.',
  stepsSecretBlocked: (count) => `Publish blocked: detected ${count} potential secret(s) in workspace files.`,
  stepsUnscanned: (files) => `Publish blocked: these files could not be checked: ${files}`,
  stepsPublishOk: (url) => `Published privately: ${url}`,
  stepsPublishConfirmBtn: 'Confirm push',
  stepsPublishCancelBtn: 'Cancel',
  stepsPublishPreviewMeta: (repo, count) => `Repo: ${repo} · ${count} file(s)`,
  stepsPublishExistingOrigin: (url) => `Existing origin found: ${url}`,
  stepsPublishReplaceOrigin: 'Replace existing origin remote',
  designTitle: 'Pick a design direction before building',
  designSub: 'Generated 3 distinct, script-free HTML options. Pick your favorite or skip straight to coding.',
  designPickBtn: (idx) => `Choose #${idx}`,
  designSkipBtn: 'Start directly',
  designDestLocal: 'Local folder',
  designDestGithub: 'Private GitHub',
  designChosenNote: (name) => `Saved "${name}" to DESIGN.md`,
  ownerAskTitle: 'Paid orchestrator is currently unavailable',
  ownerAskSub: 'Alto never silently downgrades to a free orchestrator — you decide.',
  ownerAskResetHint: (ts) => `Earliest expected reset: ${ts}`,
  ownerAskWaitBtn: 'Wait',
  ownerAskFreeBtn: 'Continue on strongest free',
  ownerAskStopBtn: 'Stop',

  aboutBtn: 'About & Updates',
  updateAvailableBadge: 'Update available',
  aboutTitle: 'About Alto',
  aboutVersion: 'Current version',
  aboutDeveloper: 'Developer',
  aboutGithubLabel: 'GitHub',
  aboutEmailLabel: 'Email',
  aboutUpdatesTitle: 'Updates',
  aboutCheckUpdates: 'Check for Updates',
  aboutChecking: 'Checking GitHub...',
  aboutUpToDate: "You're up to date ✓",
  aboutNoReleases: 'No GitHub releases published yet.',
  aboutUpdateFound: (ver) => `New version available: v${ver}`,
  aboutDownloadInstall: 'Download & Update Now',
  aboutDownloading: (pct) => `Downloading update... ${pct}%`,
  aboutVerifying: 'Verifying installer...',
  aboutLaunching: 'Launching installer...',
  aboutLaunched: 'Installer launched — closing Alto to finish updating.',
  aboutOpenReleases: 'GitHub Releases',
  aboutReleaseNotes: "What's new:",
  aboutCheckFailed: (err) => `Update check failed: ${err}`,

  starter1Title: 'Build a web UI',
  starter1Desc: 'Create a responsive landing page or app interface',
  starter1Prompt: 'Build a modern, responsive landing page for a new software product with clean feature cards and dark/light polish.',
  starter2Title: 'Review & fix code',
  starter2Desc: 'Inspect project files, spot bugs, and fix them',
  starter2Prompt: 'Review the current project structure and list the top bugs or improvements we should tackle first.',
  starter3Title: 'Create or analyze an image',
  starter3Desc: 'Generate a new visual or drop an image to inspect',
  starter3Prompt: 'Generate a crisp, modern dark-mode hero cover image for a developer tool with subtle orange accents.',
  starter4Title: 'Create a PDF or Office doc',
  starter4Desc: 'Generate Word, Excel, PowerPoint, or PDF files',
  starter4Prompt: 'Create a clean formatted PDF document summarizing a 4-phase software launch plan.'
}

export function getUiStrings(lang: UiLang): UiStrings {
  return lang === 'en' ? EN : AR
}
