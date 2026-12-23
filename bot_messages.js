import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BOT_MESSAGES_FILE = path.join(ROOT_DIR, 'data', 'bot_messages.json');
export const BOT_MESSAGE_SEND_COUNTS_FILE = path.join(ROOT_DIR, 'data', 'bot_message_send_counts.json');

export const BOT_MESSAGE_DEFINITIONS = [
  {
    id: 'telegram_help',
    label: 'Help command',
    category: 'Telegram · Commands',
    text: `مساعدة استخدام بوت الدروس 📚

• أول مرة: افتح المحادثة الخاصة مع @eSchoolsdBot واضغط Start.

• بعد ما تضغط Start، أرسل /lesson في الخاص عشان تبدأ أو تواصل دروسك. أو اختار المسار بإرسال الأمر في الخاص: /grammar للقواعد، /spine لدروس SPINE، أو /literature لفصول Treasure Island.

• أرسل إجابات التمرين كنص في الخاص. لو في إجابات محتاجة تصحيح، حأحدد أرقام الأسئلة البتحتاج تعيدها.

• تقدر تبدّل المسار في أي وقت. تقدمك في التمرين الحالي محفوظ، ولما ترجع للمسار حتواصل من نفس الدرس.

• لو الدرس الحالي ما وصلك، أرسل /repeat لإعادة إرساله. اختيار مسار عندك فيه تمرين منتظر ما حيرسل نفس الدرس مرة تانية.

• أرسل /previous للرجوع للحصة السابقة، أو /next للانتقال للحصة الجاية. الحصص التي تستلمها تُحفظ في سجل دروسك.

• أرسل /payment لمعرفة حالة الدفع، أو /paid لإرسال بلاغ للمراجعة. أرسل صورة الإيصال في الخاص.

• في الخاص أرسل /goal لاختيار هدف أسبوعي من 1 إلى 7 حصص. حأرسل ليك ملخصًا كل يوم اثنين الساعة 6 مساءً بتوقيت السودان، وتقدر توقفه بـ /goal_off.

• في الخاص أرسل /reminder 18:30 لاختيار زمن تذكير يومي اختياري (بتوقيت السودان)، أو /reminder_off لإيقافه. تذكير التمرين بعد 8 ساعات يظل منفصلًا.

• لما تجاوب تمرين الحصة كامل وكل إجاباتك تكون صحيحة، حنحتفل بيك في القروب.

• أرسل /help في أي وقت لعرض المساعدة تاني.`
  },
  {
    id: 'telegram_new_student_onboarding',
    label: 'New-student welcome and setup (one student)',
    category: 'Telegram · Onboarding',
    placeholders: ['studentNames'],
    text: `أهلاً {{studentNames}} 👋

عشان تبدأ الدروس:
١. أمشي للخاص مع @eSchoolsdBot ودوس على زر Start.
٢. بعد ما تدوس على Start، أرسل /lesson في الخاص عشان تبدأ دروسك، أو اختار المسار طوالي من الخاص:
• /spine لدروس SPINE.
• /grammar لدروس القواعد.
• /literature لفصول Treasure Island.
الدروس كلها حتجيك في الخاص.`
  },
  {
    id: 'telegram_new_students_onboarding',
    label: 'New-student welcome and setup (group)',
    category: 'Telegram · Onboarding',
    placeholders: ['studentNames'],
    text: `أهلاً {{studentNames}} 👋

عشان تبدأوا الدروس:
١. أمشوا للخاص مع @eSchoolsdBot ودوسوا على زر Start.
٢. بعد ما تدوسوا على Start، أرسلوا /lesson في الخاص عشان تبدأوا دروسكم، أو اختاروا المسار طوالي من الخاص:
• /spine لدروس SPINE.
• /grammar لدروس القواعد.
• /literature لفصول Treasure Island.
الدروس كلها حتجيكم في الخاص.`
  },
  {
    id: 'telegram_course_selection',
    label: 'Start welcome and course selection (/start)',
    category: 'Telegram · Onboarding',
    text: `أهلين بيك 😍 اتسجلت معانا خلاص.

اختار المسار البتبدأ بيه بإرسال واحد من الأوامر دي:
• /spine لدروس SPINE.
• /grammar لدروس القواعد.
• /literature لفصول Treasure Island.

لو عندك تقدم سابق، حتواصل من الدرس الجاي.
أرسل /lesson هنا في الخاص عشان تبدأ أو تواصل الدرس، أو أرسل /grammar للقواعد، /spine لدروس SPINE، أو /literature لفصول Treasure Island.
لما تجاوب تمرين الحصة كامل وكل إجاباتك تكون صحيحة، حنحتفل بيك في القروب.

للمساعدة رسل /help

أو راسل مستر مازن هنا
@eschoolsd`
  },
  {
    id: 'telegram_task_check_failure',
    label: 'Task check temporary failure',
    category: 'Telegram · Exercises',
    text: 'ما قدرت أصحح إجابتك هسي بسبب مشكلة فنية. ما اتسجلت كغلط؛ أرسلها تاني بعد شوية.'
  },
  {
    id: 'telegram_answer_not_identified',
    label: 'Unclear answer prompt',
    category: 'Telegram · Exercises',
    placeholders: ['completed', 'total', 'questionDetails', 'replyInstruction'],
    text: 'وصلتني رسالتك، لكن ما قدرت أربطها بإجابة لسؤال باقي.\nتقدمك {{completed}} من {{total}} أسئلة، وإجاباتك الصحيحة محفوظة.\n\n{{questionDetails}}\n\n{{replyInstruction}}\nما محتاج تعيد الإجابات الصحيحة.'
  },
  {
    id: 'telegram_navigation_campaign_block',
    label: 'Navigation blocked during a lesson campaign',
    category: 'Telegram · Lessons',
    text: 'كمّل تمارين الحملة بالترتيب قبل التنقل بين الدروس.'
  },
  {
    id: 'telegram_navigation_start_first',
    label: 'Prompt to start lessons',
    category: 'Telegram · Lessons',
    text: 'أرسل /lesson أول عشان تبدأ سجل دروسك.'
  },
  {
    id: 'telegram_navigation_previous_unavailable',
    label: 'No previous lesson available',
    category: 'Telegram · Lessons',
    text: 'ما في حصة سابقة جاهزة قبل الحصة الحالية.'
  },
  {
    id: 'telegram_navigation_next_completed',
    label: 'No more lessons available',
    category: 'Telegram · Lessons',
    text: 'ما في حصة جاية متوفرة حالياً. كملت كل الدروس الجاهزة.'
  },
  {
    id: 'telegram_navigation_next_not_ready',
    label: 'Next lesson is not ready',
    category: 'Telegram · Lessons',
    text: 'الحصة الجاية لسه ما جاهزة. حأرسلها ليك أول ما يجهز محتواها.'
  },
  {
    id: 'telegram_navigation_lesson_not_ready',
    label: 'Selected lesson is not ready',
    category: 'Telegram · Lessons',
    text: 'الحصة المطلوبة ما جاهزة هسي. أرسل /lesson بعد ما يكتمل محتواها.'
  },
  {
    id: 'telegram_navigation_send_failure',
    label: 'Could not send selected lesson',
    category: 'Telegram · Lessons',
    text: 'ما قدرت أرسل الحصة المطلوبة هسي. جرّب تاني بعد شوية.'
  },
  {
    id: 'telegram_repeat_no_active_task',
    label: 'Nothing to repeat',
    category: 'Telegram · Lessons',
    text: 'ما عندك تمرين حالي لإعادة إرساله. أرسل /grammar أو /spine أو /literature لاختيار مسار.'
  },
  {
    id: 'telegram_repeat_grammar_unavailable',
    label: 'Current Grammar lesson unavailable',
    category: 'Telegram · Lessons',
    text: 'الدرس الحالي ما متوفر للإعادة هسي. أرسل /lesson بعد ما يجهز المحتوى.'
  },
  {
    id: 'telegram_repeat_track_unavailable',
    label: 'Current SPINE or Literature lesson unavailable',
    category: 'Telegram · Lessons',
    text: 'الدرس الحالي ما متوفر للإعادة هسي. أرسل أمر المسار تاني بعد ما يجهز المحتوى.'
  },
  {
    id: 'telegram_track_no_literature_lessons',
    label: 'No Literature lessons available',
    category: 'Telegram · Courses',
    text: 'ما في فصول Treasure Island جاهزة هسي.'
  },
  {
    id: 'telegram_track_no_spine_lessons',
    label: 'No SPINE lessons available',
    category: 'Telegram · Courses',
    text: 'ما في دروس مستقلة جاهزة هسي.'
  },
  {
    id: 'telegram_track_task_waiting',
    label: 'Exercise waiting for an answer',
    category: 'Telegram · Courses',
    placeholders: ['trackTitle'],
    text: 'عندك درس {{trackTitle}} الحالي منتظر إجابتك. أرسل إجابتك، أو /repeat لو الدرس ما وصلك.'
  },
  {
    id: 'telegram_track_literature_complete',
    label: 'Literature course complete',
    category: 'Telegram · Courses',
    text: 'أكملت كل فصول Treasure Island المتوفرة. برافو عليك!'
  },
  {
    id: 'telegram_track_spine_complete',
    label: 'SPINE course complete',
    category: 'Telegram · Courses',
    text: 'أكملت كل دروس Spine المتوفرة. برافو عليك!'
  },
  {
    id: 'telegram_track_previous_changed',
    label: 'Previous lesson moved to another course',
    category: 'Telegram · Courses',
    text: 'الدرس السابق اتنقل لمسار تاني؛ ما حأصحح إجابته بمفتاح مختلف. حأبدأ المسار اللي اخترته هسي.'
  },
  {
    id: 'telegram_milestone',
    label: 'Lesson completion milestone',
    category: 'Telegram · Encouragement',
    placeholders: ['lessonsCompleted'],
    text: '🎉 برافو عليك! كملت {{lessonsCompleted}} حصص بنجاح.\n\nتقدمك واضح، وخطوة صغيرة كل يوم بتقربك من هدفك. واصل بالوتيرة المناسبة ليك 🌟'
  },
  {
    id: 'telegram_payment_not_started',
    label: 'Payment period has not started',
    category: 'Telegram · Payments',
    text: 'فترة الاشتراك بتبدأ من يوم استلام أول درس. حتقدر تتابع حالة الدفع بعد ما يبدأ الدرس.'
  },
  {
    id: 'telegram_paid_before',
    label: 'Payment already confirmed',
    category: 'Telegram · Payments',
    text: 'دفعك للفترة الحالية متأكد من قبل. حفظت البلاغ الجديد للرجوع ليه.'
  },
  {
    id: 'telegram_payment_claim_received',
    label: 'Payment claim received',
    category: 'Telegram · Payments',
    text: 'وصل إشعار الدفع للمراجعة، حنراجعه وبأكد ليك. موفق يا رب!'
  },
  {
    id: 'telegram_repeat_sent',
    label: 'Lesson repeated successfully',
    category: 'Telegram · Lessons',
    text: 'تمام، أعدت إرسال الدرس في الخاص.'
  },
  {
    id: 'telegram_repeat_send_failure_group',
    label: 'Could not repeat lesson from group',
    category: 'Telegram · Lessons',
    text: 'ما قدرت أعيد إرسال الدرس في الخاص هسي. جرّب /repeat بعد شوية.'
  },
  {
    id: 'telegram_repeat_send_failure_private',
    label: 'Could not repeat lesson in private chat',
    category: 'Telegram · Lessons',
    text: 'ما قدرت أعيد إرسال الدرس هسي. جرّب /repeat بعد شوية.'
  },
  {
    id: 'telegram_course_menu_cooldown',
    label: 'Course options were just sent',
    category: 'Telegram · Courses',
    text: 'خيارات المسارات اتبعت ليك في الخاص قبل شوية. راجع المحادثة هناك.'
  },
  {
    id: 'telegram_course_menu_send_failure',
    label: 'Could not send course options',
    category: 'Telegram · Courses',
    text: 'ما قدرت أرسل خيارات المسارات في الخاص هسي. جرّب /lesson بعد شوية.'
  },
  {
    id: 'telegram_course_menu_sent',
    label: 'Course options sent',
    category: 'Telegram · Courses',
    text: 'تمام، أرسلت ليك خيارات المسارات في الخاص. اختار المسار هناك.'
  },
  {
    id: 'telegram_track_lesson_sent',
    label: 'Course lesson sent',
    category: 'Telegram · Courses',
    text: 'تمام، بعت ليك الدرس في الخاص. كل التوفيق يا رب!'
  },
  {
    id: 'telegram_lesson_delivered_group',
    label: 'Lesson delivery confirmation in group',
    category: 'Telegram · Lessons',
    placeholders: ['lessonTitle', 'studentMention'],
    text: '📚 اتبعت حصة «{{lessonTitle}}» في الخاص لـ {{studentMention}}. افتح الخاص مع البوت وابدأ الحل، وبالتوفيق!'
  },
  {
    id: 'telegram_track_lesson_send_failure',
    label: 'Could not send course lesson',
    category: 'Telegram · Courses',
    text: 'ما قدرت أرسل الدرس في الخاص هسي. جرّب تاني بعد شوية.'
  },
  {
    id: 'telegram_lesson_request_cooldown',
    label: 'Lesson request was just received',
    category: 'Telegram · Lessons',
    text: 'حسابك مسجل معانا وطلبك وصل قبل شوية. يرجى فتح الخاص مع @eSchoolsdBot واضغط Start لو لسه، وراجع آخر رسالة هناك.'
  },
  {
    id: 'telegram_grammar_task_waiting_private',
    label: 'Grammar exercise waiting in private chat',
    category: 'Telegram · Lessons',
    text: 'عندك تمرين القواعد الحالي منتظر إجابتك. أرسل إجابتك، أو /repeat لو الدرس ما وصلك.'
  },
  {
    id: 'telegram_grammar_task_waiting_group',
    label: 'Grammar exercise waiting in group',
    category: 'Telegram · Lessons',
    text: 'عندك تمرين قواعد منتظر في الخاص. أرسل إجابتك هناك، أو /repeat لو الدرس ما وصلك.'
  },
  {
    id: 'telegram_private_reply_sent',
    label: 'Private reply sent',
    category: 'Telegram · Lessons',
    text: 'تمام، رديت عليك في الخاص. راجع المحادثة هناك، كل التوفيق يا رب.'
  },
  {
    id: 'telegram_lesson_private_send_failure',
    label: 'Could not send lesson in private chat',
    category: 'Telegram · Lessons',
    text: 'واجهت مشكلة فنية في إرسال الدرس في الخاص. جرّب /lesson تاني بعد شوية.'
  },
  {
    id: 'telegram_group_answer_private',
    label: 'Ask student to answer in private chat',
    category: 'Telegram · Exercises',
    text: 'رسل لي الأجوبة في المحادثة الخاصة معاي.'
  },
  {
    id: 'telegram_announcement_opt_in',
    label: 'Announcement opt-in confirmation',
    category: 'Telegram · Preferences',
    text: 'تم تسجيل موافقتك على رسائل الإعلانات الخاصة. تقدر توقفها في أي وقت بإرسال /announcements_off.'
  },
  {
    id: 'telegram_announcement_opt_out',
    label: 'Announcement opt-out confirmation',
    category: 'Telegram · Preferences',
    text: 'تم إيقاف رسائل الإعلانات الخاصة. ما حنرسل ليك إعلانات تاني إلا لو فعلتها بإرسال /announcements_on.'
  },
  {
    id: 'telegram_celebration_info',
    label: 'Explain lesson celebrations',
    category: 'Telegram · Preferences',
    text: 'الاحتفال باسمك في القروب بيحصل تلقائياً بعد ما تجاوب تمرين الحصة كامل وكل إجاباتك تكون صحيحة.'
  },
  {
    id: 'telegram_goal_invalid',
    label: 'Invalid weekly goal',
    category: 'Telegram · Goals & reminders',
    text: 'أرسل هدفك كعدد من 1 إلى 7، مثال: /goal 3. أرسل /goal_off لو داير توقف الملخص الأسبوعي.'
  },
  {
    id: 'telegram_goal_off',
    label: 'Weekly goal turned off',
    category: 'Telegram · Goals & reminders',
    text: 'تم إيقاف ملخص الهدف الأسبوعي. تقدر تختار هدف جديد في أي وقت بإرسال /goal 3.'
  },
  {
    id: 'telegram_goal_set',
    label: 'Weekly goal saved',
    category: 'Telegram · Goals & reminders',
    placeholders: ['goal', 'goalUnit'],
    text: 'تم تسجيل هدفك: {{goal}} {{goalUnit}} في الأسبوع 🌟 حأرسل ليك ملخصًا لطيفًا كل يوم اثنين الساعة 6 مساءً بتوقيت السودان. غيّر الهدف بإرسال /goal 1 إلى /goal 7، أو أوقفه بـ /goal_off.'
  },
  {
    id: 'telegram_goal_current',
    label: 'Current weekly goal',
    category: 'Telegram · Goals & reminders',
    placeholders: ['goal', 'goalUnit'],
    text: 'هدفك الحالي {{goal}} {{goalUnit}} في الأسبوع. أرسل /goal 1 إلى /goal 7 لتغييره، أو /goal_off لإيقافه.'
  },
  {
    id: 'telegram_goal_not_set',
    label: 'No weekly goal set',
    category: 'Telegram · Goals & reminders',
    text: 'اختار هدفًا واقعيًا من 1 إلى 7 حصص في الأسبوع، مثال: /goal 3. حأرسل ليك ملخصًا كل يوم اثنين الساعة 6 مساءً بتوقيت السودان، وتقدر تغيّر الهدف أو توقفه في أي وقت.'
  },
  {
    id: 'telegram_reminder_invalid',
    label: 'Invalid daily reminder time',
    category: 'Telegram · Goals & reminders',
    text: 'اكتب الزمن بصيغة 24 ساعة، مثال: /reminder 18:30. أرسل /reminder_off لإيقاف التذكير.'
  },
  {
    id: 'telegram_reminder_off',
    label: 'Daily reminder turned off',
    category: 'Telegram · Goals & reminders',
    text: 'تم إيقاف تذكير الحصة اليومي. تقدر تختار زمن جديد بإرسال /reminder 18:30.'
  },
  {
    id: 'telegram_reminder_set',
    label: 'Daily reminder saved',
    category: 'Telegram · Goals & reminders',
    placeholders: ['time'],
    text: 'تم ضبط تذكيرك اليومي على {{time}} بتوقيت السودان. حأذكرك بلطف لو عندك تمرين منتظر وما كنت نشطت اليوم. أرسل /reminder_off لإيقافه.'
  },
  {
    id: 'telegram_reminder_current',
    label: 'Current daily reminder time',
    category: 'Telegram · Goals & reminders',
    placeholders: ['time'],
    text: 'زمن تذكيرك اليومي {{time}} بتوقيت السودان. أرسل /reminder 18:30 لتغييره أو /reminder_off لإيقافه.'
  },
  {
    id: 'telegram_reminder_not_set',
    label: 'No daily reminder set',
    category: 'Telegram · Goals & reminders',
    text: 'ما عندك تذكير يومي مفعّل. اختار زمنًا بصيغة 24 ساعة، مثال: /reminder 18:30.'
  },
  {
    id: 'telegram_numbered_lesson_not_ready',
    label: 'Numbered lesson is not ready',
    category: 'Telegram · Lessons',
    placeholders: ['lessonNumber'],
    text: 'ما لقيت الحصة رقم {{lessonNumber}} جاهزة. راجع رقم الحصة أو جرّب بعد ما يجهز التمرين والفيديو.'
  },
  {
    id: 'telegram_numbered_lesson_send_failure',
    label: 'Could not send numbered lesson',
    category: 'Telegram · Lessons',
    text: 'ما قدرت أرسل ليك الحصة هسي بسبب مشكلة فنية. جرّب بعد شوية.'
  },
  {
    id: 'telegram_answer_lesson_changed',
    label: 'Lesson changed before answer was checked',
    category: 'Telegram · Exercises',
    text: 'الحصة اتغيرت قبل ما أراجع إجابتك. جاوب على تمرين آخر حصة وصلتك.'
  },
  {
    id: 'telegram_private_account_not_linked',
    label: 'Private account not linked to the class',
    category: 'Telegram · Account setup',
    text: 'ما قدرت أحدد فصلك الدراسي تلقائياً. راسل الإدارة عشان يحددوا صفك، وبعدها حتقدر تطلب دروسك من الخاص.'
  },
  {
    id: 'telegram_private_account_link_here',
    label: 'Link account from class before using private commands',
    category: 'Telegram · Account setup',
    text: 'أرسل /start هنا في الخاص أولاً عشان أجهز حسابك، وبعدها أرسل /lesson لطلب درسك. لو ما ظهرت ليك خيارات الدروس، راسل الإدارة لتحديد صفك.'
  },
  {
    id: 'telegram_receipt_before_first_lesson',
    label: 'Send receipt after receiving first lesson',
    category: 'Telegram · Payments',
    text: 'فترة الاشتراك بتبدأ من يوم استلام أول درس؛ أرسل الإيصال بعد ما يبدأ الدرس.'
  },
  {
    id: 'telegram_receipt_not_recognized',
    label: 'Receipt could not be recognized',
    category: 'Telegram · Payments',
    text: 'ما قدرت أتعرف على الإيصال كدفع مكتمل. أرسل صورة واضحة للإيصال أو أرسل /paid عشان نراجع البلاغ يدوياً.'
  },
  {
    id: 'telegram_receipt_received',
    label: 'Receipt received for review',
    category: 'Telegram · Payments',
    text: 'وصل إشعار الدفع للمراجعة، حنراجعه وبأكد ليك. موفق يا رب!'
  },
  {
    id: 'telegram_receipt_review_failure',
    label: 'Could not review payment receipt',
    category: 'Telegram · Payments',
    text: 'ما قدرت أراجع الإيصال هسي، وما اتسجل الدفع كمدفوع. جرّب تاني بعد شوية أو أرسل /paid عشان نراجع البلاغ يدوياً.'
  },
  {
    id: 'telegram_payment_information',
    label: 'Payment information',
    category: 'Telegram · Payments',
    text: 'رسوم الاشتراك الشهري 17 ألف جنيه سوداني، عن طريق بنكك.\n\nرقم الحساب: 2865022\nباسم: مازن محمد أحمد الصديق صالح\n\nورسل الإشعار هنا نفس المحادثة دي\n\nبعد الدفع أرسل /paid عشان نراجع الإشعار.'
  },
  {
    id: 'telegram_paid_before_first_lesson',
    label: 'Payment claim before first lesson',
    category: 'Telegram · Payments',
    text: 'فترة الاشتراك بتبدأ من يوم استلام أول درس. أرسل /paid بعد ما يبدأ الدرس.'
  },
  {
    id: 'telegram_group_receipt_private',
    label: 'Ask student to send receipt privately',
    category: 'Telegram · Payments',
    text: 'عشان خصوصيتك، أرسل إيصال الدفع في الخاص. افتح المحادثة الخاصة معاي واضغط Start، وبعدها أرسل صورة الإيصال.'
  },
  {
    id: 'telegram_five_lesson_payment_reminder',
    label: 'Payment information after five lessons',
    category: 'Telegram · Payments',
    placeholders: ['paymentInformation'],
    text: 'ما شاء الله، كملت 5 دروس بنجاح 😍 عشان تواصل معانا، {{paymentInformation}}'
  },
  {
    id: 'telegram_weekly_goal_met',
    label: 'Weekly goal achieved',
    category: 'Telegram · Goals & reminders',
    placeholders: ['completed', 'completedUnit', 'goal', 'goalUnit'],
    text: 'ملخص الأسبوع الفات 🌟\n\nكملت {{completed}} {{completedUnit}} وحققت هدفك الأسبوعي! برافو عليك، استمر بالوتيرة المناسبة ليك.\n\nهدفك الحالي {{goal}} {{goalUnit}} في الأسبوع. أرسل /goal لو داير تغيّره.'
  },
  {
    id: 'telegram_weekly_goal_not_met',
    label: 'Weekly progress summary',
    category: 'Telegram · Goals & reminders',
    placeholders: ['completed', 'goal', 'goalUnit'],
    text: 'ملخص الأسبوع الفات 🌱\n\nكملت {{completed}} من هدفك، {{goal}} {{goalUnit}} في الأسبوع الفات. الأسبوع الجديد فرصة نبدأ من وين وقفنا ونقرب لهدفنا من جديد. حتى عشرة دقايق بتفرق.\n\nأرسل /lesson لما تكون جاهز. أرسل /goal لو داير تغيّر هدفك.'
  },
  {
    id: 'telegram_daily_motivation_reminder',
    label: 'Daily motivation reminder',
    category: 'Telegram · Goals & reminders',
    text: 'سلام 🌟 ده الزمن البحددته للحصة. حتى عشرة دقايق بتفرق؛ افتح الحصة الحالية وابدأ من وين وقفت. لو اليوم ما مناسب، ما في مشكلة—نواصل لما تكون جاهز.'
  }
];

const definitionsById = new Map(BOT_MESSAGE_DEFINITIONS.map(message => [message.id, message]));

export class BotMessageValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BotMessageValidationError';
    this.code = 'INVALID_BOT_MESSAGES';
  }
}

function readOverrides(filePath) {
  try {
    const overrides = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new Error('Bot message overrides must be a JSON object.');
    }
    return overrides;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function validateMessageText(definition, text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 4096) {
    throw new BotMessageValidationError(
      `Message "${definition.id}" must contain 1–4,096 characters.`
    );
  }
  const placeholders = definition.placeholders || [];
  for (const placeholder of placeholders) {
    if (!text.includes(`{{${placeholder}}}`)) {
      throw new BotMessageValidationError(
        `Message "${definition.id}" must include {{${placeholder}}}.`
      );
    }
  }
  const allowedPlaceholders = new Set(placeholders);
  for (const match of text.matchAll(/\{\{([^{}]+)\}\}/g)) {
    if (!allowedPlaceholders.has(match[1])) {
      throw new BotMessageValidationError(
        `Message "${definition.id}" contains an unsupported placeholder.`
      );
    }
  }
}

function resolveText(definition, overrides) {
  const override = overrides[definition.id];
  if (typeof override !== 'undefined') {
    validateMessageText(definition, override);
    return override;
  }
  return definition.text;
}

function getMatchingMessageIds(text, filePath) {
  if (typeof text !== 'string') return [];
  const overrides = readOverrides(filePath);
  return BOT_MESSAGE_DEFINITIONS
    .filter(definition => {
      const template = resolveText(definition, overrides);
      const parts = template.split(/(\{\{[a-zA-Z][a-zA-Z0-9]*\}\})/g);
      const expression = parts.map(part =>
        /^\{\{[a-zA-Z][a-zA-Z0-9]*\}\}$/.test(part)
          ? '[\\s\\S]*?'
          : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      ).join('');
      return new RegExp(expression).test(text);
    })
    .map(definition => definition.id);
}

function readSendCounts(filePath) {
  try {
    const counts = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!counts || typeof counts !== 'object' || Array.isArray(counts) ||
        Object.values(counts).some(count => !Number.isSafeInteger(count) || count < 0)) {
      throw new Error('Bot message send counts must be a JSON object of non-negative whole numbers.');
    }
    return counts;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

export function getBotMessageSendCounts(filePath = BOT_MESSAGE_SEND_COUNTS_FILE) {
  const counts = readSendCounts(filePath);
  return Object.fromEntries(BOT_MESSAGE_DEFINITIONS.map(({ id }) => [id, counts[id] || 0]));
}

export function recordBotMessageSent(
  text,
  messagesFile = BOT_MESSAGES_FILE,
  countsFile = BOT_MESSAGE_SEND_COUNTS_FILE
) {
  const matchingIds = getMatchingMessageIds(text, messagesFile);
  if (!matchingIds.length) return getBotMessageSendCounts(countsFile);

  const counts = readSendCounts(countsFile);
  for (const id of matchingIds) {
    if (!Number.isSafeInteger(counts[id] || 0) || counts[id] === Number.MAX_SAFE_INTEGER) {
      throw new RangeError(`Bot message send count cannot be incremented for ${id}.`);
    }
    counts[id] = (counts[id] || 0) + 1;
  }

  fs.mkdirSync(path.dirname(countsFile), { recursive: true });
  const temporaryPath = `${countsFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(counts, null, 2), 'utf8');
    fs.renameSync(temporaryPath, countsFile);
  } catch (error) {
    try {
      fs.rmSync(temporaryPath, { force: true });
    } catch (cleanupError) {
      console.error('[Bot messages] Could not remove temporary send-count file:', cleanupError.message);
    }
    throw error;
  }
  return getBotMessageSendCounts(countsFile);
}

export function listBotMessages(filePath = BOT_MESSAGES_FILE) {
  const overrides = readOverrides(filePath);
  return BOT_MESSAGE_DEFINITIONS.map(definition => ({
    id: definition.id,
    label: definition.label,
    category: definition.category,
    text: resolveText(definition, overrides),
    defaultText: definition.text,
    placeholders: definition.placeholders || []
  }));
}

export function getBotMessage(id, values = {}, filePath = BOT_MESSAGES_FILE) {
  const definition = definitionsById.get(id);
  if (!definition) throw new Error(`Unknown bot message: ${id}`);
  const text = resolveText(definition, readOverrides(filePath));
  return text.replace(/\{\{([a-zA-Z][a-zA-Z0-9]*)\}\}/g, (placeholder, key) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) {
      throw new Error(`Missing value for bot message placeholder: ${key}`);
    }
    return String(values[key]);
  });
}

export function saveBotMessages(messages, filePath = BOT_MESSAGES_FILE) {
  if (!Array.isArray(messages) || messages.length !== BOT_MESSAGE_DEFINITIONS.length) {
    throw new BotMessageValidationError('Submit every bot message to save the message catalog.');
  }
  const submitted = new Map();
  for (const message of messages) {
    const definition = definitionsById.get(message?.id);
    if (!definition || submitted.has(message.id)) {
      throw new BotMessageValidationError(
        'The message catalog contains an unknown or duplicate message.'
      );
    }
    validateMessageText(definition, message.text);
    submitted.set(message.id, message.text);
  }
  if (submitted.size !== BOT_MESSAGE_DEFINITIONS.length) {
    throw new BotMessageValidationError('Submit every bot message to save the message catalog.');
  }

  const overrides = Object.fromEntries([...submitted].filter(([id, text]) =>
    text !== definitionsById.get(id).text));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(overrides, null, 2), 'utf8');
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(temporaryPath, { force: true });
    } catch (cleanupError) {
      console.error('[Bot messages] Could not remove temporary message file:', cleanupError.message);
    }
    throw error;
  }
  return listBotMessages(filePath);
}
