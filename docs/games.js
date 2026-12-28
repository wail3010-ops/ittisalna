// «اتصالنا» — منطق الألعاب التسع النقي (يعمل في المتصفح وفي Node للاختبار).
//
// ===== المخطط الموحّد v2 (canonical، مشترك حرفيًا مع أندرويد) =====
// المغلف: {type:'game', v:2, gameId, kind, action, state, move?,
//   players:[{code,name}], host, groupId, accepted:[code], status,
//   from, fromName, ts}
// action: invite|accept|decline|move|state|rematch|quit|hand|commit|reveal
// الحالة العامة state (لا يد خاصة ولا كلمة ولا رزمة فيها):
//   {v:2, gameId, kind, seq, status:'waiting|playing|finished',
//    phase, round, starterIndex, starter, turnIndex, turnCode, turn,
//    winnerCode, winner, draw, scores:{code:int}, message, lastAction,
//    ...حقول اللعبة}
//   seq لا يُصفَّر أبدًا (يزداد عبر الجولات)، وround رقم الجولة،
//   والبادئ يدور (starterIndex+1) كل جولة جديدة باتفاق الطرفين
//   (rematch اقتراح ثم قبول الطرف الآخر، والمضيف يبدأ).
//   الحقول المزدوجة التمثيل جزء من المخطط ويجب أن تتطابق دائمًا:
//   turn=turnCode وturnIndex موضعه؛ board مصفوفة خلايا وboardText
//   نصها ('.' فارغة)؛ counts خريطة بالرمز وcountsList بالترتيب؛
//   top/topCard نص بطاقة وdiscardTop كائنها؛ indicatorTile نص قطعة
//   وindicator كائنها؛ currentColor اسم وcurrentColorCode حرف؛
//   faceUp=flipped؛ len=wordLength؛ deckCount=drawCount؛
//   direction=dir؛ message=lastAction؛ winnerCode/winner/draw.
//   canonicalizeState() يفرض التطابق ويحوّل حالات ما قبل v2.
// الحركات move (تُثرى بـcanonicalMove قبل الإرسال):
//   tictactoe {cell} | connect4 {col} | memory {cell,index}|{flipBack:true}
//   rps commit {hash,commit,round} ثم reveal {choice,salt,round}
//   quiz commit {hash,commit,qIndex} ثم reveal {answer,salt,qIndex}
//     (التزام sha256(answer+':'+salt)؛ المضيف يكشف بـ{reveal:true}
//      بعد كل الكشوف أو المهلة+ثانيتين، ثم {next:true}؛ 100 نقطة
//      للإجابة الصحيحة بلا مكافأة سرعة)
//   wordguess {letter} (المضيف حاكم، الكلمة لا تُرسل: len+wordHash فقط)
//   dice commit {hash,commit,turnCount} ثم reveal {nonce,turnCount}
//     (التزام sha256(nonce)؛ القيمة أول بايت من
//      sha256(gameId+turnCount+playerCode+nonce) ‏%6+1؛ 6 دور إضافي؛
//      سباق إلى 50؛ يتحقق الطرفان، لا مضيف حاكم)
//   colorcards {play:'R5',playId,color:'red',chosenColor:'R'} |
//     {draw:true}|{pass:true}|{callLast:true}
//     (بطاقة: R/G/B/Y+0-9/skip/rev/+2 أو W أو W+4؛ نداء «بطاقة
//      أخيرة» وإلا سحب بطاقتين عند البقاء بواحدة؛ نقاط الفائز من
//      بطاقات الباقين: برية 50 وحركة 20 ورقم بقيمته)
//   okey {draw:'pile'|'discard',drawPile,takeDiscard} |
//     {discard:'0-5',discardId} |
//     {finish:{discard:'0-5',discardId,melds?},finishTile:'0-5'} |
//     {gosterme:true}
//     (قطعة: '<لون 0-3>-<1-13>' أو FJ؛ نقاط: الفائز +100×المضاعف،
//      والباقون -مجموع قيم قطعهم×المضاعف (الأوكي 25 والكاذب بوجه
//      الأوكي)، çift أو رمي الأوكي يضاعف، gösterme ‏+50،
//      نفاد الكومة تعادل)
// اليد الخاصة action:'hand' لصاحبها فقط:
//   move:{hand:['R5',...], handObjects:[{id,color,value}...]} و
//   state:{hand:[objects], myHand:[objects]}؛ ونسخة الحالة المحفوظة
//   لصاحب اليد وحدها تحمل state.myHand (كائنات).
// المواضيع المحفوظة: .../game/<gameId> للحالة و.../game/<gameId>/hand
// لليد، مشفرة لرمز المستقبِل، وتُمْسح عند quit/رفض الجولة الجديدة.
// ألعاب المضيف الحاكم: quiz/wordguess/colorcards/okey (الحركات
// للمضيف، يتحقق ويبث). الباقي يتحقق كل طرف بإعادة الحساب.
// mathrace {answer} | numguess {guess} | highcard {draw:true}
//   (حتمية من seed، يتحقق كل طرف: state.seed/qIndex/roundNo/
//   guesses[{code,value,hint}]/draws/lastResult[/lastDraws/secret])
// baloot (مضيف حاكم، 4 لاعبين شركاء متقابلون): {bid:'pass'|'sun'|
//   'hokm', suit?} ثم {card:'S7'}؛ phase bid1|bid2|play، ويد خاصة
//   نصوص 'S7'..'CA' (5 ثم 8)، flipCard/buyer/contract/trump/trick/
//   trickCodes/counts/match0/match1 حتى 152 بنطًا.
// carrom (مضيف حاكم، لاعبان): {strikerX,angle,power}؛ المضيف يحسب
//   الفيزياء الحتمية ويبث state.discs[{id,t,x,y}] وlastShot{pre,
//   actorIdx,strikerX,angle,power,seq} لإعادة التشغيل كحركة عند
//   العملاء (t: 0 أبيض، 1 أسود، 2 ملكة؛ queenPending/shotCount).
// huroof «حروف» (مضيف حاكم وحكم): فريقان 2-8 لاعبين يتناوبهم
// المضيف (الأول أخضر=1 يصل الأعلى بالأسفل، والثاني أحمر=2 يصل
// اليمين باليسار)، لوحة سداسية 5×5 بـ25 حرفًا عربيًا بلا تكرار
// state.board[25] صفًا صفًا وstate.owner[25] ‏0/1/2، وstate.teams
// ‏{code:1|2} (وteamOf مرادفها). state.turnTeam يبدأ بالأخضر،
// وstate.phase ‏'pick'|'question'|'over'. الحركات move.action:
// ‏{action:'pick',cell} من لاعب الفريق الحالي لخلية غير مملوكة،
// فيبث المضيف state.question={cell,letter,text,choices[4],
// correctIndex,deadlineTs} من بنك الأسئلة (إجابة تبدأ بالحرف إن
// أمكن وإلا سؤال عام)؛ {action:'answer',choice} خلال 30 ثانية:
// الصحيحة تملّك الخلية ويبقى الدور للفريق نفسه، والخاطئة/انتهاء
// الوقت {action:'timeout'} (المضيف فقط) ينقل الدور وتبقى الخلية
// حرة. {action:'judge',correct} تجاوز حكم المضيف أثناء السؤال.
// جيران السداسي (r,c): ‏(r,c±1),(r±1,c),(r-1,c+1),(r+1,c-1)؛
// وصل طرفين متقابلين (BFS) ينهي: phase:'over' وwinnerTeam
// والنقاط عدد الخلايا المملوكة (teamScores وscores لكل لاعب
// بعدد خلايا فريقه)، والجولة الجديدة حروف جديدة.
// الخلط الحتمي: بذرة نصية ← FNV-1a ← mulberry32 ← Fisher-Yates من
// النهاية (ذاكرة/مسابقات). توزيع البطاقات/القطع سرّي عند المضيف.

export const GAME_KINDS = {
  tictactoe: { label:'إكس أو', icon:'❌', min:2, max:2, hostAuth:false,
    desc:'ثلاثة في صف واحد على لوحة 3×3' },
  rps: { label:'حجرة ورقة مقص', icon:'✊', min:2, max:2, hostAuth:false,
    desc:'الأفضل من خمس جولات (أول من يفوز بثلاث)' },
  connect4: { label:'أربع في صف', icon:'🔴', min:2, max:2, hostAuth:false,
    desc:'أسقط قرصك واصنع أربعة متتالية' },
  memory: { label:'ذاكرة', icon:'🧠', min:2, max:4, hostAuth:false,
    desc:'طابِق الأزواج على لوحة 4×4، والمطابقة تمنح دورًا إضافيًا' },
  quiz: { label:'مسابقات', icon:'❓', min:2, max:8, hostAuth:true,
    desc:'10 أسئلة، 15 ثانية لكل سؤال، إجابات متزامنة' },
  wordguess: { label:'تخمين الكلمة', icon:'🔤', min:2, max:6, hostAuth:true,
    desc:'المضيف يختار كلمة والباقون يخمنون حروفها (6 أخطاء)' },
  dice: { label:'نرد', icon:'🎲', min:2, max:4, hostAuth:false,
    desc:'سباق إلى 50، ورمية 6 تمنح دورًا إضافيًا' },
  colorcards: { label:'أونو', icon:'🃏', min:2, max:4, hostAuth:true,
    desc:'طابِق اللون أو الرقم، وتخلّص من بطاقاتك أولًا' },
  okey: { label:'أوكي التركية', icon:'🀄', min:2, max:4, hostAuth:true,
    desc:'رتّب قطعك مجموعات وسلاسل وأنهِ برمي قطعة أخيرة' },
  gomoku: { label:'خمسة في صف', icon:'⚫', min:2, max:2, hostAuth:false,
    desc:'لوحة 15×15 — اصنع خمسة متتالية' },
  snakes: { label:'ثعبان وسلم', icon:'🐍', min:2, max:4, hostAuth:false,
    desc:'سباق إلى 100 بالسلالم والثعابين' },
  checkers: { label:'داما', icon:'👑', min:2, max:2, hostAuth:false,
    desc:'أسر إلزامي وترقية لملك' },
  dominoes: { label:'دومينو', icon:'🁢', min:2, max:4, hostAuth:true,
    desc:'طابِق الطرفين وافرغ يدك' },
  ludo: { label:'لودو مبسط', icon:'🏠', min:2, max:4, hostAuth:false,
    desc:'قطعتان لكل لاعب — أخرج بـ6 واصطد الخصوم' },
  battleship: { label:'سفن حربية', icon:'🚢', min:2, max:2,
    hostAuth:false, desc:'موضّع سفنك سرًا وأغرق سفن الخصم' },
  crossword: { label:'كلمات متقاطعة', icon:'✏️', min:2, max:6,
    hostAuth:true, desc:'سباق ملء الحروف بالأدلة' },
  sudoku: { label:'سودوكو تنافسي', icon:'🔢', min:2, max:6,
    hostAuth:true, desc:'نفس اللغز — أول من يكمله' },
  race2048: { label:'2048 تنافسي', icon:'🧮', min:2, max:4,
    hostAuth:false, desc:'سباق نقاط 3 دقائق' },
  drawguess: { label:'رسم وتخمين', icon:'🎨', min:2, max:6,
    hostAuth:true, desc:'المضيف يرسم والباقون يخمنون' },
  outsider: { label:'برا السالفة', icon:'🕵️', min:3, max:8,
    hostAuth:true, desc:'كلمة سرية للجميع عدا واحد — اسأل وصوّت واكشفه' },
  huroof: { label:'حروف', icon:'⬢', min:2, max:8,
    hostAuth:true, desc:'فريقان أخضر وأحمر على لوحة حروف سداسية 5×5 — أجب صح واصِل طرفيك' },
  mathrace: { label:'سباق الحساب', icon:'➗', min:2, max:2,
    hostAuth:false, desc:'20 سؤال حساب بالتناوب' },
  numguess: { label:'تخمين الرقم', icon:'🎯', min:2, max:2,
    hostAuth:false, desc:'خمّن الرقم 1-100 بالتلميحات' },
  highcard: { label:'الرقم الأكبر', icon:'🂡', min:2, max:2,
    hostAuth:false, desc:'7 جولات، صاحب الرقم الأكبر يفوز' },
  baloot: { label:'بلوت', icon:'♠️', min:4, max:4,
    hostAuth:true, desc:'بلوت: صن وحكم ومشاريع حتى 152' },
  carrom: { label:'كيرم', icon:'🎯', min:2, max:2,
    hostAuth:true, desc:'كيرم: اضرب الأقراص نحو جيوب الزوايا' },
};
export const GAME_KIND_LIST = Object.keys(GAME_KINDS);
export const isGameKind = k => Object.prototype.hasOwnProperty.call(GAME_KINDS, k);
// ألعاب أُزيلت بطلب المستخدم: ليست في القائمة، دعواتها وحركاتها
// تُتجاهل، ولعبة قديمة محفوظة تظهر برسالة الإزالة فقط (لا لعب).
export const REMOVED_GAME_KINDS = {
  chess: { label:'شطرنج', icon:'♟️',
    message:'♟️ أُزيلت لعبة الشطرنج من «اتصالنا» ولم تعد متاحة للعب.' },
};
export const isRemovedGameKind = k =>
  Object.prototype.hasOwnProperty.call(REMOVED_GAME_KINDS, k);

// v1.37: شرح «؟ طريقة اللعب» القصير لكل لعبة، مطابق لمنطق
// اللعبة الفعلي أعلاه ومطابق لنص أندرويد gameRulesText
// (عدا أسماء أزرار رفّ الأوكي). يعرضه app.js بخط كبير.
export const GAME_RULES = {
  tictactoe: "تناوبا وضع ❌ و⭕ على لوحة 3×3.\nأول من يكمل ثلاثة في صف أو عمود أو قطر يفوز، وامتلاء اللوحة دون فائز = تعادل.",
  rps: "حجرة تكسر المقص ✂️، والمقص يقص الورقة، والورقة تغلف الحجرة.\nتختاران في الوقت نفسه ولا يستطيع أحد تغيير اختياره بعد رؤية اختيار الآخر. أول من يفوز بثلاث جولات يفوز بالمباراة.",
  connect4: "اضغط أي عمود فيسقط قرصك إلى أسفله.\nأول من يصل أربعة أقراص في صف أفقي أو عمودي أو مائل يفوز.",
  memory: "اقلب بطاقتين في دورك على لوحة 4×4.\nإن تطابقتا تحتفظ بالزوج وتأخذ دورًا إضافيًا، وإن اختلفتا تنقلبان ويمر الدور. صاحب أزواج أكثر في النهاية يفوز.",
  quiz: "10 أسئلة، و15 ثانية لكل سؤال، وتجيبون جميعًا في الوقت نفسه فلا نسخ من أحد.\nالإجابة الصحيحة = 100 نقطة، وصاحب النقاط الأكثر في النهاية يفوز.",
  wordguess: "المضيف يختار كلمة عربية سرية لا تُرسل لأحد، والباقون يخمنون حروفها بالتناوب.\nالحرف الصحيح +10، ومن يكمل الكلمة +50 إضافية ويفوز. عند 6 حروف خاطئة يفوز المضيف.",
  dice: "تناوبوا رمي النرد، ويُضاف الرقم إلى مجموعك.\nأول من يصل مجموعه إلى 50 يفوز، ورمية 6 تمنحك دورًا إضافيًا.",
  colorcards: "7 بطاقات لكل لاعب. العب بطاقة تطابق اللون الحالي أو الرقم أو الحركة، أو بطاقة برية واختر اللون.\n«تخطي» يتجاوز التالي، «عكس» يعكس الاتجاه (ومع لاعبين يعمل كتخطي)، +٢ والبرية +٤ تجعلان التالي يسحب ويخسر دوره.\nإن لم تستطع اللعب اسحب بطاقة: يمكنك لعبها فورًا أو تمرير الدور. نادِ «بطاقة أخيرة!» قبل أن تبقى ببطاقة واحدة وإلا سحبت بطاقتين. أول من يفرغ يده يفوز.",
  okey: "• المؤشر والأوكي: تُكشف بلاطة «المؤشر» أعلى الشاشة، و«الأوكي ★» هو بلاطة نفس لونها برقم أكبر بواحد (بعد 13 يأتي 1). الأوكي بري: يحل محل أي بلاطة تحتاجها.\n• البلاطة المزيفة (الجوكر الكاذب): ليست برية؛ تعمل فقط كبلاطة الأوكي نفسها بلونها ورقمها.\n• البداية: البادئ يأخذ 15 بلاطة ويرمي أولًا دون سحب، والباقون 14 بلاطة.\n• دورك: اسحب بلاطة من الرزمة أو خذ آخر مرمية بزر «خذها»، ثم ارمِ بضغطة واحدة: البلاطة المقترحة مميّزة بإطار أخضر نابض وزر «ارمِ المقترحة»، أو المس أي بلاطة لتحديدها ثم المسها مجددًا لرميها.\n• المجموعات الصحيحة: 3 أو 4 بلاطات بنفس الرقم وألوان مختلفة (مثل أحمر 7، أسود 7، فيروزي 7)، أو تسلسل 3 فأكثر بنفس اللون وأرقام متتالية (مثل أحمر 4-5-6). يجوز 12-13-1 ولا يجوز 13-1-2.\n• الفوز: عندما تكون بلاطاتك 14 مجموعةً كاملة أو 7 أزواج متطابقة، اضغط «🏁 إنهاء» وسيتحقق التطبيق من ترتيبك تلقائيًا.\n• النقاط: الفائز +100، وكل خاسر يخسر مجموع أرقام بلاطاته المتبقية (الأوكي = 25). الإنهاء بـ7 أزواج أو برمي الأوكي نفسه يضاعف النقاط، وإظهار بلاطة مطابقة للمؤشر قبل أول رمية (gösterme) يعطي +50. نفاد الرزمة = تعادل.\n• ترتيب رفّك: اسحب البلاطات بإصبعك، أو اضغط بلاطتين لتبديل مكانيهما، والترتيب التلقائي يجمع مجموعاتك ويفصلها بفراغات عند كل سحب (وزر «🪄 ترتيب تلقائي» يعيده)، وإن صارت يدك جاهزة للفوز ظهر تنبيه ذهبي وبلاطة الإنهاء مميّزة.",
  gomoku: "لوحة 15×15: ضع حجرك بالتناوب.\nأول من يصنع خمسة متتالية أفقيًا أو عموديًا أو قطريًا يفوز.",
  snakes: "ارمِ النرد وتقدم بعدد الرقم: السلالم تصعدك والثعابين تنزلك.\nالوصول إلى 100 يجب أن يكون دقيقًا (الزائد يرتد للخلف)، ورمية 6 تمنح دورًا إضافيًا.",
  checkers: "حرّك قطعة قطريًا للأمام، والأسر إلزامي: اقفز فوق قطعة الخصم إلى خانة فارغة، ويمكنك الأسر للخلف ومتابعة الأسر بنفس القطعة في نفس الدور.\nالوصول لآخر صف يرقّي القطعة لملك يتحرك قطريًا في كل الاتجاهات. اسر كل قطع الخصم أو اتركه بلا حركات لتفوز.",
  dominoes: "العب قطعة يطابق أحد طرفيها أحد طرفي السلسلة على الطاولة.\nإن لم عندك قطعة مطابقة اسحب من البنك، أو مرّر إن فرغ البنك. أول من يفرغ يده يفوز، وإن أُغلقت اللعبة فاز صاحب أقل مجموع نقاط في يده.",
  ludo: "قطعتان لكل لاعب. أخرج قطعة من البيت برمية 6، ثم تقدم بها حول المسار.\nالوقوف على قطعة خصم يعيدها إلى بيتها. دور إضافي عند رمية 6 أو أسر أو وصول قطعة. أول من يوصل القطعتين يفوز.",
  battleship: "موضّع سفنك سرًا على لوحة 8×8 (سفينتان من 3 وواحدة من 2، لا تتلامس)، ثم أطلق على خانات الخصم بالتناوب.\nالإصابة تمنحك طلقة أخرى. أول من يصيب كل خانات سفن الخصم يفوز، ويُتحقق من التموضع في النهاية فالكاذب يخسر.",
  crossword: "سباق على نفس الشبكة: اختر خلية ثم حرفًا مستعينًا بالأدلة.\nالحرف الصحيح +10 والخاطئ -2، وصاحب النقاط الأكثر عند اكتمال الشبكة يفوز.",
  sudoku: "نفس لغز السودوكو للجميع، وكلٌّ يحل على لوحته الخاصة: اختر خلية فارغة ثم رقمًا.\nالرقم الصحيح +10 والخاطئ -5، وأول من يكمل كل الخانات يفوز.",
  race2048: "سباق 3 دقائق: حرّك لوحتك بالأسهم فتنزلق الأرقام، والمتساوية منها تندمج في رقم أكبر (2+2=4).\nصاحب النقاط الأكثر عند انتهاء الوقت يفوز.",
  drawguess: "المضيف يرسم كلمة عربية سرية والباقون يكتبون تخمينهم، خلال دقيقتين.\nمن يخمّن صح أولًا يأخذ +100 والرسام +50، وانتهاء الوقت دون تخمين = تعادل.",
  outsider: "كلمة سرية تصل الجميع عدا واحد «برا السالفة» يعرف القسم فقط.\nاسألوا بعضكم دون كشف الكلمة، ثم صوّتوا سرًا على من برا. إن كُشف خمّن الكلمة من 4 خيارات: إن أصاب +100 له، وإن أخطأ +50 للباقين. وإن لم يُكشف فاز بـ+100.",
  huroof: "فريقان على لوحة حروف 5×5: 🟢 الأخضر يوصّل أعلى اللوحة بأسفلها، و🔴 الأحمر يوصّل يمينها بيسارها. الأخضر يبدأ.\nفي دور فريقك اختر حرفًا غير مأخوذ فيظهر سؤال إجابته تبدأ بذلك الحرف غالبًا، ولكم 30 ثانية. أي لاعب من الفريق يستطيع الاختيار والإجابة، والمضيف حكم للإجابات الصوتية.\nالإجابة الصحيحة تلوّن الخلية بلون فريقك ويبقى الدور لكم؛ الخاطئة أو انتهاء الوقت ينقلان الدور للفريق الآخر. أول فريق يصل جهتَيه بسلسلة خلايا متجاورة من لونه يفوز.",
  mathrace: "20 سؤال حساب (جمع وطرح وضرب) بالتناوب، 10 أسئلة لكل لاعب.\nاختر الإجابة الصحيحة من أربعة خيارات: الصحيحة +10 نقاط. صاحب النقاط الأكثر يفوز.",
  numguess: "رقم سري من 1 إلى 100.\nخمّنا بالتناوب، وبعد كل تخمين يظهر تلميح: الرقم أكبر أو أصغر، ويضيق النطاق. من يخمّن الرقم بالضبط يفوز.",
  highcard: "7 جولات. في كل جولة يسحب كل لاعب بطاقة من 1 إلى 13.\nصاحب الرقم الأكبر يكسب الجولة، وصاحب جولات أكثر في النهاية يفوز.",
  baloot: "4 لاعبين، شريكك يقابلك. 32 ورقة (7 إلى آس).\nالشراء: تُكشف ورقة، وبالتناوب: حكم (نوع المكشوفة) أو صن أو بس، ثم جولة ثانية حكم بنوع آخر. المشتري يأخذ المكشوفة وتُكمل الأوراق إلى 8.\nاللعب: اتبع النوع إن استطعت، وإلا اقطع بالحكم إن عندك. في الحكم الولد أقوى ثم 9.\nالمشاريع تُحسب تلقائيًا: سرا 20، خمسين 50، مية 100، أربع مية 400 في الصن، وبلوت (شيخ وبنت الحكم) 20.\nالحساب بالأبناط حتى 152، وإن خسر المشتري النشرة أخذ الخصم كل شيء (خسران).",
  carrom: "لوحة مربعة وجيوب في الزوايا الأربع.\nحرّك المضرب على خطك الأسفل بالسحب، ثم اسحب على اللوحة لتحديد الاتجاه والقوة، واضغط «اضرب».\nالقرص الأبيض أو الأسود في الجيب = 10 نقاط ويستمر دورك. الملكة الحمراء = 50 لكن يجب «تغطيتها» بإسقاط قرص آخر في ضربتك التالية وإلا عادت للوسط.\nإن سقط مضربك في الجيب فهو خطأ: −10 ويمر الدور. تنتهي اللعبة بانتهاء الأقراص وصاحب النقاط الأكثر يفوز.",
  chess: "أُزيلت لعبة الشطرنج من «اتصالنا» ولم تعد متاحة للعب.",
};


const clone = o => JSON.parse(JSON.stringify(o));
export const playerCodes = players => (players || []).map(p => p.code);
const nextCode = (players, code, step = 1) => {
  const codes = playerCodes(players);
  const i = codes.indexOf(code);
  return codes[(i + step + codes.length * 10) % codes.length];
};
const zeroScores = players =>
  Object.fromEntries(playerCodes(players).map(c => [c, 0]));

// ---------- sha256 متزامن (لالتزامات rps/quiz/dice في المنطق النقي) ----------
const SHA_K = [
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
export function sha256HexSync(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes); padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, bitLen >>> 0);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 4294967296));
  let h = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
           0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i-15],7) ^ rotr(w[i-15],18) ^ (w[i-15] >>> 3);
      const s1 = rotr(w[i-2],17) ^ rotr(w[i-2],19) ^ (w[i-2] >>> 10);
      w[i] = (w[i-16] + s0 + w[i-7] + s1) >>> 0;
    }
    let [a,b,c,d,e,f,g,hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA_K[i] + w[i]) >>> 0;
      const S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h = h.map((v, i) => (v + [a,b,c,d,e,f,g,hh][i]) >>> 0);
  }
  return h.map(v => v.toString(16).padStart(8, '0')).join('');
}
export const rpsCommitHashSync = (choice, salt) =>
  sha256HexSync(String(choice) + String(salt));
export const quizCommitHashSync = (answer, salt) =>
  sha256HexSync(answer + ':' + salt);
export const diceCommitHashSync = nonce => sha256HexSync(String(nonce));
export function diceValue(gameId, turnCount, playerCode, nonce) {
  const h = sha256HexSync(String(gameId) + turnCount + playerCode + nonce);
  return (parseInt(h.slice(0, 2), 16) % 6) + 1;
}

// RNG حتمي من بذرة نصية (FNV-1a + mulberry32): نفس الخلط عند الطرفين
export function seededRng(seed) {
  let h = 0x811c9dc5;
  const s = String(seed || 'ittisalna');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0;
  }
  let a = h || 1;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function shuffled(arr, rng) {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
export const randomSeed = () =>
  Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

// ---------- تحويلات البطاقات/القطع (نص ↔ كائن) ----------
export const CARD_COLORS = ['red', 'yellow', 'green', 'blue'];
export const CARD_COLOR_LABELS = {
  red:'أحمر', yellow:'أصفر', green:'أخضر', blue:'أزرق', wild:'برية',
};
export const CARD_VALUE_LABELS = {
  skip:'تخطي ⏭', reverse:'عكس 🔄', '+2':'+٢', wild:'برية 🌈', '+4':'برية +٤',
};
const CARD_LETTER = { red:'R', green:'G', blue:'B', yellow:'Y' };
const CARD_NAME = { R:'red', G:'green', B:'blue', Y:'yellow' };
export function cardFace(card) {
  if (!card) return '';
  if (typeof card === 'string') return card;
  if (card.color === 'wild') return card.value === '+4' ? 'W+4' : 'W';
  const v = card.value === 'reverse' ? 'rev' : card.value;
  return (CARD_LETTER[card.color] || 'W') + v;
}
export function cardObject(face, id) {
  const f = cardFace(face);
  if (f === 'W') return { id: id || 'f-W', color:'wild', value:'wild' };
  if (f === 'W+4') return { id: id || 'f-W+4', color:'wild', value:'+4' };
  const v = f.slice(1);
  return { id: id || ('f-' + f), color: CARD_NAME[f[0]] || 'wild',
    value: v === 'rev' ? 'reverse' : v };
}
export const isValidCardFace = f =>
  f === 'W' || f === 'W+4' || /^[RGBY]([0-9]|skip|rev|\+2)$/.test(f || '');
export function buildColorDeck() {
  const deck = [];
  let n = 0;
  for (const color of CARD_COLORS) {
    deck.push({ id:'c' + (n++), color, value:'0' });
    for (let v = 1; v <= 9; v++)
      for (let k = 0; k < 2; k++) deck.push({ id:'c' + (n++), color, value:String(v) });
    for (const value of ['skip', 'reverse', '+2'])
      for (let k = 0; k < 2; k++) deck.push({ id:'c' + (n++), color, value });
  }
  for (let k = 0; k < 4; k++) deck.push({ id:'c' + (n++), color:'wild', value:'wild' });
  for (let k = 0; k < 4; k++) deck.push({ id:'c' + (n++), color:'wild', value:'+4' });
  return deck;
}
export const cardPoints = card => {
  const f = cardFace(card);
  if (f === 'W' || f === 'W+4') return 50;
  const v = f.slice(1);
  return ['skip', 'rev', '+2'].includes(v) ? 20 : Number(v) || 0;
};
export const cardPlayable = (card, top, currentColor) => {
  const f = cardFace(card), t = cardFace(top);
  if (!f || !t) return false;
  if (f === 'W' || f === 'W+4') return true;
  const cur = CARD_LETTER[currentColor] || currentColor;
  if (f[0] === cur) return true;
  return f.slice(1) === t.slice(1) && t !== 'W' && t !== 'W+4';
};

export const OKEY_COLORS = ['red', 'black', 'orange', 'teal'];
export const OKEY_COLOR_LABELS = {
  red:'أحمر', black:'أسود', orange:'برتقالي', teal:'أخضر مزرق', false:'جوكر كاذب',
};
export function tileFaceStr(tile) {
  if (!tile) return '';
  if (typeof tile === 'string') return tile;
  if (tile.color === 'false') return 'FJ';
  const i = OKEY_COLORS.indexOf(tile.color);
  return i < 0 ? '' : i + '-' + tile.num;
}
export function tileObject(face, id) {
  const f = tileFaceStr(face);
  if (f === 'FJ') return { id: id || 'f-FJ', color:'false', num:0 };
  const [c, n] = f.split('-');
  return { id: id || ('f-' + f), color: OKEY_COLORS[Number(c)] || 'false',
    num: Number(n) || 0 };
}
export const isValidTileFace = f =>
  f === 'FJ' || /^[0-3]-([1-9]|1[0-3])$/.test(f || '');
export function buildOkeyTiles() {
  const tiles = [];
  let n = 0;
  for (let copy = 0; copy < 2; copy++)
    for (const color of OKEY_COLORS)
      for (let num = 1; num <= 13; num++)
        tiles.push({ id:'t' + (n++), color, num });
  tiles.push({ id:'t' + (n++), color:'false', num:0 });
  tiles.push({ id:'t' + (n++), color:'false', num:0 });
  return tiles;
}
export const okeyFaceFor = indicator => {
  const t = tileObject(indicator);
  return { color: t.color, num: t.num === 13 ? 1 : t.num + 1 };
};
export const okeyTileStrFor = indicatorFace => {
  const f = tileFaceStr(indicatorFace);
  if (!isValidTileFace(f) || f === 'FJ') return '';
  const [c, n] = f.split('-').map(Number);
  return c + '-' + (n % 13 + 1);
};
export const isOkeyTile = (tile, okeyFace) =>
  !!tile && tileFaceStr(tile) === tileFaceStr(okeyFace);
export const isFalseJoker = tile => tileFaceStr(tile) === 'FJ';
/** قيمة القطعة في النقاط الموحدة: الأوكي 25، الكاذب بوجه الأوكي. */
export const okeyTilePoints = (tile, okeyFace) => {
  const f = tileFaceStr(tile);
  if (f === tileFaceStr(okeyFace)) return 25;
  if (f === 'FJ') return okeyFace.num;
  return Number(f.split('-')[1]) || 0;
};
const okeyHandPoints = (hand, okeyFace) =>
  hand.reduce((s, t) => s + okeyTilePoints(t, okeyFace), 0);

/** يد خاصة: نصوص وكائنات معًا (المخطط الموحد). */
export function handStrings(kind, hand) {
  return (hand || []).map(x => kind === 'okey' ? tileFaceStr(x)
    : kind === 'baloot' ? (typeof x === 'object'
        ? (x.card || (x.suit || '') + (x.rank || '')) : x)
    : kind === 'dominoes' ? (typeof x === 'object' ? x.a + '-' + x.b : x)
    : kind === 'sudoku' ? (typeof x === 'object'
        ? x.cell + ':' + x.digit : x)
    : kind === 'outsider' ? (typeof x === 'object'
        ? (x.outsider ? 'OUT' : x.word) : x)
    : cardFace(x));
}
export function handObjects(kind, hand) {
  return (hand || []).map((x, i) => {
    if (x && typeof x === 'object' && x.id) return x;
    if (kind === 'baloot') {
      const card = handStrings(kind, [x])[0];
      return { id:'h' + i + '-' + card, card,
        suit: card.slice(0, 1), rank: card.slice(1) };
    }
    if (kind === 'dominoes' || kind === 'sudoku' || kind === 'outsider') return x;
    const f = kind === 'okey' ? tileFaceStr(x) : cardFace(x);
    return kind === 'okey' ? tileObject(f, 'h' + i + '-' + f)
      : cardObject(f, 'h' + i + '-' + f);
  });
}

// ---------- إكس أو / أربع في صف ----------
const TTT_LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
export function tictactoeWinner(board) {
  const b = Array.isArray(board) ? board
    : [...String(board || '')].map(c => c === '.' ? '' : c);
  for (const line of TTT_LINES) {
    const [a, bb, c] = line;
    if (b[a] && b[a] === b[bb] && b[a] === b[c])
      return { mark: b[a], line };
  }
  return b.length === 9 && b.every(Boolean) ? { mark:'draw', line:[] } : null;
}
export const C4_COLS = 7, C4_ROWS = 6;
export function connect4DropRow(board, col) {
  const b = Array.isArray(board) ? board
    : [...String(board || '')].map(c => c === '.' ? '' : c);
  if (col < 0 || col >= C4_COLS) return -1;
  for (let r = C4_ROWS - 1; r >= 0; r--)
    if (!b[r * C4_COLS + col]) return r;
  return -1;
}
export function connect4Winner(board) {
  const b = Array.isArray(board) ? board
    : [...String(board || '')].map(c => c === '.' ? '' : c);
  const dirs = [[0,1],[1,0],[1,1],[1,-1]];
  for (let r = 0; r < C4_ROWS; r++) for (let c = 0; c < C4_COLS; c++) {
    const mark = b[r * C4_COLS + c];
    if (!mark) continue;
    for (const [dr, dc] of dirs) {
      const cells = [[r, c]];
      for (let k = 1; k < 4; k++) {
        const rr = r + dr * k, cc = c + dc * k;
        if (rr < 0 || rr >= C4_ROWS || cc < 0 || cc >= C4_COLS
            || b[rr * C4_COLS + cc] !== mark) break;
        cells.push([rr, cc]);
      }
      if (cells.length === 4)
        return { mark, line: cells.map(([rr, cc]) => rr * C4_COLS + cc) };
    }
  }
  return b.length === 42 && b.every(Boolean) ? { mark:'draw', line:[] } : null;
}

// ---------- حجرة ورقة مقص ----------
export const RPS_CHOICES = ['rock', 'paper', 'scissors'];
export const RPS_LABELS = { rock:'✊ حجرة', paper:'✋ ورقة', scissors:'✌️ مقص' };
export const RPS_TARGET_WINS = 3;
export function rpsRoundWinner(a, b) {
  if (a === b) return 0;
  const beats = { rock:'scissors', scissors:'paper', paper:'rock' };
  return beats[a] === b ? 1 : 2;
}

// ---------- ذاكرة ----------
export const MEMORY_SYMBOLS = ['🍎','🍌','🍇','🍓','🍊','🍋','🍉','🍒'];
export function memoryLayout(seed) {
  return shuffled([0,1,2,3,4,5,6,7,0,1,2,3,4,5,6,7], seededRng(seed));
}
export function memoryBoard(seed) {
  return memoryLayout(seed).map(i => MEMORY_SYMBOLS[i]);
}

// ---------- مسابقات ----------
export const QUIZ_QUESTIONS = 10;
export const QUIZ_SECONDS = 15;
export const QUIZ_BANK_VERSION = 1;
export const QUIZ_POINTS = 100;
export const QUIZ_CATEGORIES = {
  all:'كل الأقسام', general:'معلومات عامة', islamic:'إسلامية', family:'عائلية',
};
export function quizPickQuestions(bank, seed, category = 'all') {
  const all = (bank && Array.isArray(bank.questions)) ? bank.questions : [];
  // أسئلة cat:'huroof' للعبة «حروف» فقط، لا تدخل مسابقات أبدًا
  // (لذلك لم يتغير bankVersion عند إضافتها إلى البنك).
  const quiz = all.filter(q => q.cat !== 'huroof');
  const pool = category && category !== 'all'
    ? quiz.filter(q => q.cat === category) : quiz;
  return shuffled(pool, seededRng(seed)).slice(0, QUIZ_QUESTIONS);
}
export function quizChoiceOrder(seed, question) {
  const id = typeof question === 'string' ? question : question.id;
  return shuffled([0, 1, 2, 3], seededRng(seed + ':' + id));
}
export const quizPoints = correct => correct ? QUIZ_POINTS : 0;

// ---------- حروف (huroof) ----------
export const HUROOF_LETTERS = [...'ابتثجحخدذرزسشصضطظعغفقكلمنهوي'];
export const HUROOF_SIZE = 5;
export const HUROOF_SECONDS = 30;
export const HUROOF_TEAM_LABELS = { 1:'أخضر', 2:'أحمر' };
/** توزيع الفرق بالتناوب بترتيب اللاعبين: الأول (المضيف) أخضر. */
export function huroofTeams(players) {
  const teams = {};
  playerCodes(players).forEach((c, i) => { teams[c] = i % 2 ? 2 : 1; });
  return teams;
}
/** جيران الخلية السداسية بالضبط: (r,c±1),(r±1,c),(r-1,c+1),(r+1,c-1). */
export function huroofNeighbors(cell) {
  const r = Math.floor(cell / HUROOF_SIZE), c = cell % HUROOF_SIZE;
  const diag = r % 2 === 0 ? c - 1 : c + 1; // odd-r (v46 rectangular)
  return [[r, c - 1], [r, c + 1], [r - 1, diag], [r - 1, c],
    [r + 1, diag], [r + 1, c]]
    .filter(([rr, cc]) => rr >= 0 && rr < HUROOF_SIZE
      && cc >= 0 && cc < HUROOF_SIZE)
    .map(([rr, cc]) => rr * HUROOF_SIZE + cc);
}
/** الفريق الواصل بين طرفيه (BFS): أخضر أعلى↔أسفل، أحمر يمين↔يسار. */
export function huroofWinnerTeam(owner) {
  const own = Array.isArray(owner) ? owner
    : [...String(owner || '')].map(Number);
  for (const team of [1, 2]) {
    const starts = [], seen = new Set(), queue = [];
    for (let i = 0; i < HUROOF_SIZE; i++) {
      const cell = team === 1 ? i : i * HUROOF_SIZE + HUROOF_SIZE - 1;
      if (own[cell] === team) starts.push(cell);
    }
    for (const cell of starts) { seen.add(cell); queue.push(cell); }
    while (queue.length) {
      const cell = queue.shift();
      const r = Math.floor(cell / HUROOF_SIZE), c = cell % HUROOF_SIZE;
      if (team === 1 ? r === HUROOF_SIZE - 1 : c === 0) return team;
      for (const n of huroofNeighbors(cell))
        if (own[n] === team && !seen.has(n)) {
          seen.add(n); queue.push(n);
        }
    }
  }
  return 0;
}
export const huroofClaimedCounts = owner => ({
  1: (owner || []).filter(o => o === 1).length,
  2: (owner || []).filter(o => o === 2).length,
});
/** أول حرف من كلمة بعد التطبيع وحذف «ال» التعريف (النيل ← ن). */
export function huroofInitial(word) {
  let w = normalizeArabicWord(word);
  if (w.startsWith('ال') && [...w].length > 2) w = w.slice(2);
  return [...w][0] || '';
}
/**
 * سؤال المضيف لحرف الخلية من بنك الأسئلة: يُفضَّل سؤال «حروف»
 * كل خياراته تبدأ بالحرف (فلا تُعرف الإجابة من الحرف وحده)، ثم
 * أي سؤال كل خياراته تبدأ به، ثم إجابته تبدأ به، وإلا سؤال عام.
 * يتجنب usedIds ما أمكن. يعيد {id,text,choices,correctIndex}.
 */
export function huroofPickQuestion(bank, letter, seed, usedIds = []) {
  const all = (bank && Array.isArray(bank.questions))
    ? bank.questions.filter(q => q && q.q
        && Array.isArray(q.choices) && q.choices.length === 4
        && Number.isInteger(q.answer)) : [];
  if (!all.length) return null;
  const starts = q => huroofInitial(q.choices[q.answer]) === letter;
  const allStart = q => q.choices.every(
    ch => huroofInitial(ch) === letter);
  const tiers = [
    q => q.cat === 'huroof' && allStart(q),
    q => allStart(q),
    q => starts(q),
    () => true,
  ];
  const rng = seededRng(seed);
  let picked = null;
  for (const fresh of [true, false]) {
    for (const tier of tiers) {
      const pool = all.filter(q => tier(q)
        && (!fresh || !usedIds.includes(q.id)));
      if (pool.length) {
        picked = shuffled(pool, rng)[0];
        break;
      }
    }
    if (picked) break;
  }
  const order = shuffled([0, 1, 2, 3], rng);
  return { id: picked.id || '', text: picked.q,
    choices: order.map(i => picked.choices[i]),
    correctIndex: order.indexOf(picked.answer) };
}

// ---------- تخمين الكلمة ----------
export const WORDGUESS_MAX_WRONG = 6;
export const WORDGUESS_WORDS = [
  'مدرسة','حديقة','بحر','قمر','شمس','كتاب','سيارة','طائرة','تفاح','برتقال',
  'مسجد','عائلة','صديق','قهوة','شاي','خبز','حليب','وردة','شجرة','نهر',
  'جبل','صحراء','مطر','ثلج','ريح','نجمة','باب','نافذة','كرسي','طاولة',
  'قلم','دفتر','ساعة','هاتف','كمبيوتر','دراجة','سفينة','قطار','حصان','جمل',
  'أسد','فيل','طائر','سمكة','فراشة','نحلة','عسل','سكر','ملح','زيت',
  'أرز','تمر','عنب','ليمون','بطيخ','خيار','طماطم','بطاطس','جزر','بصل',
];
const ARABIC_LETTER = /^[ء-ي]$/;
/** التطبيع الموحد: حذف التشكيل والتطويل، وتوحيد الهمزات والألف المقصورة. */
export function normalizeArabicWord(word) {
  return String(word || '').trim()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[إأآ]/g, 'ا').replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و').replace(/ئ/g, 'ي');
}
export function isValidGuessWord(word) {
  const w = normalizeArabicWord(word);
  return w.length >= 2 && w.length <= 10
    && [...w].every(ch => ARABIC_LETTER.test(ch));
}
export const wordPattern = (word, guessed) =>
  [...word].map(ch => guessed.includes(ch) ? ch : 'ـ').join(' ');

// ---------- نرد ----------
export const DICE_TARGET = 50;

// ---------- أوكي: مجموعات/حلّال (كائنات) ----------
function okeyEffective(tile, okeyFace) {
  if (isOkeyTile(tile, okeyFace)) return null;
  if (isFalseJoker(tile)) return { color: okeyFace.color, num: okeyFace.num };
  const t = tileObject(tile);
  return { color: t.color, num: t.num };
}
export function isValidOkeyMeld(tiles, okeyFace) {
  if (!Array.isArray(tiles) || tiles.length < 3 || tiles.length > 13) return false;
  const eff = tiles.map(t => okeyEffective(t, okeyFace));
  const fixed = eff.filter(Boolean);
  const wilds = eff.length - fixed.length;
  if (tiles.length <= 4 && fixed.length
      && fixed.every(f => f.num === fixed[0].num)
      && new Set(fixed.map(f => f.color)).size === fixed.length)
    return true;
  if (tiles.length <= 4 && !fixed.length && wilds >= 3) return true;
  for (const color of OKEY_COLORS) {
    if (!fixed.every(f => f.color === color)) continue;
    for (let start = 1; start + tiles.length - 1 <= 14; start++) {
      const positions = new Set();
      let okRun = true;
      for (const f of fixed) {
        const pos = (f.num === 1 && start + tiles.length - 1 === 14
          && start > 1) ? 14 : f.num;
        if (pos < start || pos >= start + tiles.length || positions.has(pos)) {
          okRun = false; break;
        }
        positions.add(pos);
      }
      if (okRun) return true;
    }
  }
  return false;
}
export function isValidOkeyPair(a, b, okeyFace) {
  const ea = okeyEffective(a, okeyFace), eb = okeyEffective(b, okeyFace);
  if (!ea || !eb) return true;
  return ea.color === eb.color && ea.num === eb.num;
}
export function solveOkeyHand(tiles, okeyFace) {
  if (!Array.isArray(tiles) || tiles.length !== 14) return null;
  const pairSolve = rest => {
    if (!rest.length) return [];
    for (let i = 1; i < rest.length; i++) {
      if (!isValidOkeyPair(rest[0], rest[i], okeyFace)) continue;
      const sub = pairSolve(rest.filter((_, k) => k !== 0 && k !== i));
      if (sub) return [[rest[0], rest[i]], ...sub];
    }
    return null;
  };
  const pairs = pairSolve(tiles);
  if (pairs) return pairs;
  const memo = new Map();
  const solve = rest => {
    if (!rest.length) return [];
    const key = rest.map(t => t.id).sort().join(',');
    if (memo.has(key)) return memo.get(key);
    let result = null;
    const first = rest[0], others = rest.slice(1);
    const maxSize = Math.min(rest.length, 14);
    const subsets = [];
    const pick = (start, chosen, size) => {
      if (chosen.length === size) { subsets.push([...chosen]); return; }
      for (let i = start; i < others.length; i++) {
        chosen.push(others[i]); pick(i + 1, chosen, size); chosen.pop();
      }
    };
    for (let size = 2; size < maxSize && !result; size++) {
      subsets.length = 0;
      pick(0, [], size);
      for (const sub of subsets) {
        const meld = [first, ...sub];
        if (!isValidOkeyMeld(meld, okeyFace)) continue;
        const ids = new Set(meld.map(t => t.id));
        const restAfter = rest.filter(t => !ids.has(t.id));
        if (restAfter.length && restAfter.length < 3) continue;
        const solved = solve(restAfter);
        if (solved) { result = [meld, ...solved]; break; }
      }
    }
    if (!result && isValidOkeyMeld(rest, okeyFace)) result = [rest];
    memo.set(key, result);
    return result;
  };
  return solve(tiles);
}
// ---------- أوكي سهلة اللعب (محلي فقط، لا يغيّر البروتوكول) ----------
// ترتيب تلقائي: أكبر تغطية ممكنة بمجموعات/سلاسل صحيحة (أو أزواج
// çift إن غطّت أكثر)، والباقي «فضلات» منفصلة، مع اقتراح رمي أضعف
// فضلة (الأقل ارتباطًا ببقية اليد، ولا يُقترح الأوكي أبدًا ما دام
// بديل موجودًا)، وكشف يد الفوز الجاهزة وبلاطة رميها الأخيرة.
const okeySortMeld = (group, okeyFace) => {
  const eff = group.map(t => ({ t, e: okeyEffective(t, okeyFace) }));
  const fixed = eff.filter(x => x.e);
  const sameNum = fixed.length > 1
    && fixed.every(x => x.e.num === fixed[0].e.num);
  const has13 = fixed.some(x => x.e.num === 13);
  const rank = x => !x.e ? 99 : sameNum
    ? OKEY_COLORS.indexOf(x.e.color)
    : (x.e.num === 1 && has13 ? 14 : x.e.num);
  return eff.sort((a, b) => rank(a) - rank(b)).map(x => x.t);
};
function okeyUsefulness(tile, hand, okeyFace) {
  const e = okeyEffective(tile, okeyFace);
  if (!e) return 100; // الأوكي البري: لا يُرمى
  let score = isFalseJoker(tile) ? 40 : 0;
  for (const other of hand) {
    if (other.id === tile.id) continue;
    const o = okeyEffective(other, okeyFace);
    if (!o) { score += 1; continue; }
    if (o.color === e.color && o.num === e.num) score += 4; // زوج
    else if (o.num === e.num) score += 3; // مجموعة نفس الرقم
    else if (o.color === e.color) {
      const d = Math.abs(o.num - e.num);
      const wrap = (e.num === 1 && o.num >= 12)
        || (o.num === 1 && e.num >= 12);
      if (d === 1 || wrap) score += 3;
      else if (d === 2) score += 1;
    }
  }
  return score;
}
export function arrangeOkeyHand(tiles, okeyFace) {
  const hand = Array.isArray(tiles) ? [...tiles] : [];
  const empty = { groups: [], leftovers: hand, suggestedDiscard: null,
    winning: false, winningDiscard: null, pairs: false };
  if (!hand.length || !okeyFace) return empty;
  const n = hand.length;
  // كل المجموعات الصحيحة بحجم 3-5 كأقنعة بتات (سلسلة أطول تنقسم
  // لمجموعات 3-5 صحيحة، فلا حاجة لأحجام أكبر)
  const candByTile = Array.from({ length: n }, () => []);
  const combos = (start, chosen, size) => {
    if (chosen.length === size) {
      if (isValidOkeyMeld(chosen.map(i => hand[i]), okeyFace)) {
        const mask = chosen.reduce((m, i) => m | (1 << i), 0);
        for (const i of chosen) candByTile[i].push(mask);
      }
      return;
    }
    for (let i = start; i < n; i++) {
      chosen.push(i); combos(i + 1, chosen, size); chosen.pop();
    }
  };
  for (let size = 3; size <= Math.min(5, n); size++) combos(0, [], size);
  const pop = x => { let c = 0; while (x) { x &= x - 1; c++; } return c; };
  const lowest = mask => 31 - Math.clz32(mask & -mask);
  const maskTiles = mask => hand.filter((_, i) => mask & (1 << i));
  // تغطية كاملة بمجموعات (بحث بأول بلاطة + مذكرة أقنعة)
  const exactMemo = new Map();
  const exact = mask => {
    if (!mask) return [];
    if (exactMemo.has(mask)) return exactMemo.get(mask);
    let result = null;
    const i = lowest(mask);
    for (const cand of candByTile[i]) {
      if ((cand & mask) !== cand) continue;
      const sub = exact(mask ^ cand);
      if (sub) { result = [cand, ...sub]; break; }
    }
    exactMemo.set(mask, result);
    return result;
  };
  // تغطية كاملة بأزواج çift
  const pairMemo = new Map();
  const exactPairs = mask => {
    if (!mask) return [];
    if (pairMemo.has(mask)) return pairMemo.get(mask);
    let result = null;
    const i = lowest(mask);
    for (let j = i + 1; j < n && !result; j++) {
      if (!(mask & (1 << j))) continue;
      if (!isValidOkeyPair(hand[i], hand[j], okeyFace)) continue;
      const sub = exactPairs(mask ^ (1 << i) ^ (1 << j));
      if (sub) result = [(1 << i) | (1 << j), ...sub];
    }
    pairMemo.set(mask, result);
    return result;
  };
  const full = (1 << n) - 1;
  const finish = (masks, discardIdx, pairs) => ({
    groups: masks.map(m => okeySortMeld(maskTiles(m), okeyFace)),
    leftovers: discardIdx == null ? [] : [hand[discardIdx]],
    suggestedDiscard: discardIdx == null ? null : hand[discardIdx],
    winning: true,
    winningDiscard: discardIdx == null ? null : hand[discardIdx],
    pairs });
  if (n === 14) {
    const pairs = exactPairs(full);
    if (pairs) return finish(pairs, null, true);
    const melds = exact(full);
    if (melds) return finish(melds, null, false);
  }
  if (n === 15) {
    for (let d = 0; d < n; d++) {
      const rest = full ^ (1 << d);
      const pairs = exactPairs(rest);
      if (pairs) return finish(pairs, d, true);
      const melds = exact(rest);
      if (melds) return finish(melds, d, false);
    }
  }
  // أكبر تغطية جزئية بمجموعات
  const bestMemo = new Map();
  const best = mask => {
    if (!mask) return { masks: [], covered: 0 };
    if (bestMemo.has(mask)) return bestMemo.get(mask);
    const i = lowest(mask);
    let result = best(mask ^ (1 << i)); // تركها فضلة
    for (const cand of candByTile[i]) {
      if ((cand & mask) !== cand) continue;
      const sub = best(mask ^ cand);
      const covered = sub.covered + pop(cand);
      if (covered > result.covered)
        result = { masks: [cand, ...sub.masks], covered };
    }
    bestMemo.set(mask, result);
    return result;
  };
  let { masks, covered } = best(full);
  let pairs = false;
  // وضع الأزواج إن غطّى أكثر بوضوح (طريق çift)
  const usedPair = new Set(), pairMasks = [];
  for (let i = 0; i < n; i++) {
    if (usedPair.has(i)) continue;
    for (let j = i + 1; j < n; j++) {
      if (usedPair.has(j)) continue;
      if (!okeyEffective(hand[i], okeyFace)
          || !okeyEffective(hand[j], okeyFace)) continue;
      if (!isValidOkeyPair(hand[i], hand[j], okeyFace)) continue;
      usedPair.add(i); usedPair.add(j);
      pairMasks.push((1 << i) | (1 << j));
      break;
    }
  }
  if (pairMasks.length * 2 > covered + 2) {
    masks = pairMasks; covered = pairMasks.length * 2; pairs = true;
  }
  const inGroup = masks.reduce((m, x) => m | x, 0);
  const leftovers = hand.filter((_, i) => !(inGroup & (1 << i)))
    .sort((a, b) =>
      okeyUsefulness(a, hand, okeyFace) - okeyUsefulness(b, hand, okeyFace)
      || okeyTilePoints(b, okeyFace) - okeyTilePoints(a, okeyFace));
  return { groups: masks.map(m => okeySortMeld(maskTiles(m), okeyFace)),
    leftovers, suggestedDiscard: leftovers[0] || null,
    winning: false, winningDiscard: null, pairs };
}
export function validateOkeyFinish(hand, discardId, meldIdGroups, okeyFace) {
  const discard = hand.find(t => t.id === discardId);
  if (!discard || hand.length !== 15) return false;
  const rest = hand.filter(t => t.id !== discardId);
  if (!Array.isArray(meldIdGroups) || !meldIdGroups.length) return false;
  const used = meldIdGroups.flat();
  if (used.length !== 14 || new Set(used).size !== 14) return false;
  const byId = Object.fromEntries(rest.map(t => [t.id, t]));
  if (!used.every(id => byId[id])) return false;
  if (meldIdGroups.length === 7
      && meldIdGroups.every(g => g.length === 2
        && isValidOkeyPair(byId[g[0]], byId[g[1]], okeyFace)))
    return true;
  return meldIdGroups.every(g => isValidOkeyMeld(g.map(id => byId[id]), okeyFace));
}

// ---------- توحيد الحالة (canonicalize) ----------
export function canonicalizeState(kind, stateIn, players, gameId) {
  if (!stateIn || typeof stateIn !== 'object') return stateIn;
  const codes = playerCodes(players);
  const s = clone(stateIn);
  s.v = 2;
  if (gameId) s.gameId = gameId;
  s.kind = kind;
  s.seq = Number.isInteger(s.seq) ? s.seq : 1;
  if (kind === 'rps' && s.rpsRound == null && s.commits)
    s.rpsRound = s.round || 1;
  s.round = s.matchRound || (kind === 'rps' ? (s.round && s.rpsRound && s.round !== s.rpsRound ? s.round : 1) : (s.round || 1));
  s.starterIndex = Number.isInteger(s.starterIndex) ? s.starterIndex
    : Number.isInteger(s.starter) ? s.starter : 0;
  if (codes.length) s.starterIndex =
    ((s.starterIndex % codes.length) + codes.length) % codes.length;
  s.starter = s.starterIndex;
  let turnIndex = Number.isInteger(s.turnIndex) ? s.turnIndex
    : Number.isInteger(s.turn) ? s.turn
    : codes.indexOf(s.turnCode || s.turn);
  if (turnIndex < 0) turnIndex = s.starterIndex;
  if (codes.length) turnIndex =
    ((turnIndex % codes.length) + codes.length) % codes.length;
  s.turnIndex = turnIndex;
  s.turnCode = codes[turnIndex] || null;
  s.turn = s.turnCode;
  if (s.phase === 'answer') s.phase = 'question';
  s.status = s.status || (s.phase === 'finished' ? 'finished'
    : s.phase === 'waiting' ? 'waiting' : 'playing');
  if (s.phase === 'finished') s.status = 'finished';
  if (!s.phase) s.phase = s.status === 'waiting' ? 'waiting'
    : s.status === 'finished' ? 'finished' : 'playing';
  // «حروف» مرحلتها النهائية 'over' بنص البروتوكول المشترك
  if (s.status === 'finished' && kind !== 'huroof') s.phase = 'finished';
  s.draw = !!s.draw || s.winner === 'draw';
  s.winnerCode = s.winnerCode
    || (s.winner && s.winner !== 'draw' ? s.winner : null);
  if (s.status === 'finished' && !s.winnerCode) s.draw = true;
  if (s.winnerCode) s.draw = false;
  s.winner = s.draw ? 'draw' : s.winnerCode;
  s.scores = { ...zeroScores(players), ...(s.scores || {}) };
  s.message = s.message || s.lastAction || '';
  s.lastAction = s.message;

  if (kind === 'tictactoe' || kind === 'connect4') {
    const size = kind === 'tictactoe' ? 9 : 42;
    let cells = Array.isArray(s.board) ? [...s.board]
      : [...String(s.boardText || s.board || '')]
          .map(c => c === '.' ? '' : c);
    while (cells.length < size) cells.push('');
    s.board = cells.slice(0, size);
    s.boardText = s.board.map(c => c || '.').join('');
    const marks = kind === 'tictactoe' ? ['X', 'O'] : ['R', 'Y'];
    s.marks = {};
    codes.forEach((c, i) => {
      s.marks[c] = i === s.starterIndex ? marks[0] : marks[1];
    });
    if (!Array.isArray(s.line)) s.line = [];
  }
  if (kind === 'memory') {
    s.matched = s.matched || [];
    s.flipped = s.flipped || s.faceUp || [];
    s.faceUp = s.flipped;
    s.pairs = { ...zeroScores(players), ...(s.pairs || s.scores || {}) };
    s.scores = { ...s.pairs };
    s.revealUntil = s.revealUntil || 0;
  }
  if (kind === 'rps') {
    s.rpsRound = s.rpsRound || 1;
    s.roundWins = { ...zeroScores(players),
      ...(s.roundWins || s.scores || {}) };
    s.scores = { ...s.roundWins };
    s.commits = s.commits || {};
    s.reveals = s.reveals || {};
    s.committed = Object.keys(s.commits);
    s.revealed = Object.keys(s.reveals);
    if (s.lastRound) {
      const lr = s.lastRound;
      lr.choices = lr.choices || Object.fromEntries(
        codes.filter(c => lr[c]).map(c => [c, lr[c]]));
      for (const c of codes) if (lr.choices[c]) lr[c] = lr.choices[c];
      lr.winnerCode = lr.winnerCode
        || (lr.winner && lr.winner !== 'draw' ? lr.winner : null);
      lr.winner = lr.winnerCode || 'draw';
      lr.round = lr.round || Math.max(1, s.rpsRound - 1);
    } else s.lastRound = null;
  }
  if (kind === 'quiz') {
    s.seed = s.seed || '';
    s.bankVersion = s.bankVersion || QUIZ_BANK_VERSION;
    s.category = s.category || 'all';
    s.questionIds = s.questionIds || [];
    s.qIndex = s.qIndex || 0;
    s.deadline = s.deadline || 0;
    s.commits = s.commits || {};
    s.reveals = s.reveals || {};
    s.answered = Object.keys(s.commits).length
      ? Object.keys(s.commits) : (s.answered || []);
    const cc = s.reveal && s.reveal.correctChoice != null
      ? s.reveal.correctChoice
      : (s.correct != null && s.correct >= 0 ? s.correct : null);
    s.correct = cc == null ? -1 : cc;
    if (s.reveal) {
      s.reveal.correctChoice = cc;
      s.reveal.choices = s.reveal.choices || {};
      s.reveal.gained = s.reveal.gained || {};
    } else s.reveal = null;
    s.revealAt = s.revealAt || 0;
    s.revealUntil = s.revealUntil || (s.revealAt ? s.revealAt + 5000 : 0);
  }
  if (kind === 'wordguess') {
    s.host = s.host || codes[0] || '';
    s.hostCode = s.host;
    s.wordLength = s.wordLength || s.len || 0;
    s.len = s.wordLength;
    s.guessed = s.guessed || [];
    s.wrong = s.wrong || [];
    if (!s.revealed && s.pattern)
      s.revealed = s.pattern.split(' ')
        .map(c => c === 'ـ' ? '_' : c).join('');
    s.revealed = s.revealed || '_'.repeat(s.wordLength);
    s.pattern = [...s.revealed].map(c => c === '_' ? 'ـ' : c).join(' ');
    if (s.status === 'finished' && s.word) s.revealedWord = s.word;
    if (s.revealedWord) s.word = s.revealedWord;
    else delete s.word;
  }
  if (kind === 'dice') {
    s.positions = { ...zeroScores(players),
      ...(s.positions || s.scores || {}) };
    s.scores = { ...s.positions };
    s.turnCount = s.turnCount || 0;
    s.commit = s.commit || null;
    s.lastRoll = s.lastRoll || null;
  }
  if (kind === 'colorcards' || kind === 'okey' || kind === 'baloot') {
    let counts = {};
    if (s.counts && !Array.isArray(s.counts)) counts = { ...s.counts };
    else if (Array.isArray(s.countsList))
      codes.forEach((c, i) => counts[c] = s.countsList[i] || 0);
    else if (Array.isArray(s.counts))
      codes.forEach((c, i) => counts[c] = s.counts[i] || 0);
    s.counts = Object.fromEntries(codes.map(c => [c, counts[c] || 0]));
    s.countsList = codes.map(c => s.counts[c]);
  }
  if (kind === 'colorcards') {
    s.topCard = cardFace(s.topCard || s.top || s.discardTop);
    s.top = s.topCard;
    s.discardTop = cardObject(s.topCard,
      s.discardTop && s.discardTop.id);
    const cur = CARD_LETTER[s.currentColor] ? s.currentColor
      : (s.currentColorCode || s.currentColor || '');
    s.currentColorCode = CARD_LETTER[cur] || cur
      || cardFace(s.topCard)[0];
    s.currentColor = CARD_NAME[s.currentColorCode] || 'red';
    s.direction = s.direction || s.dir || 1;
    s.dir = s.direction;
    s.deckCount = s.deckCount != null ? s.deckCount : (s.drawCount || 0);
    s.drawCount = s.deckCount;
    s.drawnByCode = s.drawnByCode || s.drewBy || null;
    if (s.drawnPending === false) s.drawnByCode = null;
    else if (s.drawnByCode) s.drawnPending = true;
    s.drewBy = s.drawnByCode || '';
    s.calledLast = s.calledLast || [];
    s.gained = s.gained || 0;
  }
  if (['gomoku','checkers','chess'].includes(kind)) {
    const size = kind === 'gomoku' ? 225 : 64;
    s.boardText = String(s.boardText || '.'.repeat(size))
      .padEnd(size, '.').slice(0, size);
    s.board = [...s.boardText].map(c => c === '.' ? '' : c);
  }
  if (kind === 'snakes' || kind === 'ludo') {
    s.turnCount = s.turnCount || 0;
    s.commit = s.commit || null;
    s.lastRoll = s.lastRoll || null;
  }
  if (kind === 'snakes')
    s.positions = { ...zeroScores(players), ...(s.positions || {}) };
  if (kind === 'okey') {
    s.indicatorTile = tileFaceStr(s.indicatorTile || s.indicator);
    s.indicator = tileObject(s.indicatorTile,
      s.indicator && s.indicator.id);
    s.okeyTile = okeyTileStrFor(s.indicatorTile);
    s.okeyFace = tileObject(s.okeyTile);
    delete s.okeyFace.id;
    s.discards = codes.map((c, i) =>
      ((s.discards || [])[i] || []).map(tileFaceStr));
    s.discardTopTile = tileFaceStr(s.discardTopTile || s.discardTop)
      || null;
    s.discardTop = s.discardTopTile
      ? tileObject(s.discardTopTile, s.discardTop && s.discardTop.id)
      : null;
    s.pileCount = s.pileCount || 0;
    s.gostermeCode = s.gostermeCode || s.gosterme || null;
    s.gosterme = s.gostermeCode || '';
    s.discardCount = s.discardCount != null ? s.discardCount
      : s.discards.reduce((a, p) => a + p.length, 0);
    s.penalties = { ...zeroScores(players), ...(s.penalties || {}) };
    if (s.status === 'finished')
      for (const c of codes) s.penalties[c] = -(s.scores[c] || 0);
    s.gained = s.gained || 0;
    s.finishKind = s.finishKind
      || (s.finishInfo ? (s.finishInfo.pairs ? 'pairs' : 'melds') : '');
    s.okeyDiscard = !!s.okeyDiscard
      || !!(s.finishInfo && s.finishInfo.okeyDiscard);
  }
  if (kind === 'huroof') {
    // اللوحة 25 حرفًا (مصفوفة أو نص) والملكية 25 قيمة 0/1/2
    let board = Array.isArray(s.board) ? [...s.board]
      : [...String(s.boardText || s.board || '')];
    board = board.slice(0, 25);
    while (board.length < 25) board.push('');
    s.board = board;
    s.boardText = board.join('');
    let owner = Array.isArray(s.owner) ? s.owner.map(Number)
      : [...String(s.owner || '')].map(Number);
    owner = owner.slice(0, 25).map(o => o === 1 || o === 2 ? o : 0);
    while (owner.length < 25) owner.push(0);
    s.owner = owner;
    // الفرق: خريطة {code:1|2} أو قائمة [{code,team}] أو teamOf؛
    // الغائب يُستكمل بالتناوب بترتيب اللاعبين
    const fallback = huroofTeams(players);
    const given = {};
    const rawTeams = s.teams || s.teamOf || s.teamByCode;
    if (Array.isArray(rawTeams))
      for (const t of rawTeams)
        if (t && t.code) given[t.code] = Number(t.team);
    else if (rawTeams && typeof rawTeams === 'object')
      for (const [c, t] of Object.entries(rawTeams))
        given[c] = Number(t);
    s.teams = Object.fromEntries(codes.map(c =>
      [c, given[c] === 1 || given[c] === 2 ? given[c] : fallback[c]]));
    s.teamOf = { ...s.teams };
    s.turnTeam = s.turnTeam === 2 ? 2 : 1;
    s.phase = s.status === 'waiting' ? 'waiting'
      : ['pick', 'question', 'over'].includes(s.phase)
      ? s.phase : s.status === 'finished' ? 'over' : 'pick';
    if (s.phase === 'over') s.status = 'finished';
    if (s.status === 'finished') s.phase = 'over';
    // السؤال الحالي بصيغته الموحدة (deadline مرادف deadlineTs)
    if (s.phase === 'question' && s.question
        && typeof s.question === 'object') {
      const q = s.question;
      q.cell = Number.isInteger(q.cell) ? q.cell : -1;
      q.letter = q.letter || s.board[q.cell] || '';
      q.text = q.text || q.q || '';
      q.choices = Array.isArray(q.choices) ? q.choices.slice(0, 4) : [];
      q.correctIndex = Number.isInteger(q.correctIndex)
        ? q.correctIndex : Number.isInteger(q.answer) ? q.answer : -1;
      q.deadlineTs = q.deadlineTs || q.deadline || 0;
      q.deadline = q.deadlineTs;
      s.question = q;
    } else s.question = null;
    s.usedQuestionIds = Array.isArray(s.usedQuestionIds)
      ? s.usedQuestionIds : [];
    s.lastResult = s.lastResult || null;
    s.bankVersion = s.bankVersion || QUIZ_BANK_VERSION;
    s.seed = s.seed || '';
    // النقاط = الخلايا المملوكة: للفريقين وللاعب بعدد خلايا فريقه
    s.teamScores = huroofClaimedCounts(s.owner);
    s.claimedCounts = { ...s.teamScores };
    s.scores = Object.fromEntries(codes.map(c =>
      [c, s.teamScores[s.teams[c]] || 0]));
    // الفائز فريق؛ winnerCode أول لاعبيه لتوافق المخطط العام
    s.winnerTeam = s.winnerTeam === 1 || s.winnerTeam === 2
      ? s.winnerTeam : 0;
    if (s.status === 'finished' && !s.winnerTeam)
      s.winnerTeam = huroofWinnerTeam(s.owner);
    if (s.winnerTeam) {
      s.draw = false;
      if (s.teams[s.winnerCode] !== s.winnerTeam)
        s.winnerCode = codes.find(c => s.teams[c] === s.winnerTeam)
          || null;
      s.winner = s.winnerCode;
    } else if (s.status === 'finished') {
      s.draw = true; s.winnerCode = null; s.winner = 'draw';
    }
    // turnCode ممثل الفريق الحالي (أي لاعب منه يستطيع اللعب)
    const rep = codes.findIndex(c => s.teams[c] === s.turnTeam);
    if (rep >= 0) {
      s.turnIndex = rep;
      s.turnCode = codes[rep];
      s.turn = s.turnCode;
    }
  }
  if (kind === 'mathrace' || kind === 'numguess'
      || kind === 'highcard') {
    s.seed = s.seed || '';
    s.qIndex = s.qIndex || 0;
    s.roundNo = s.roundNo || 1;
    s.guesses = Array.isArray(s.guesses) ? s.guesses : [];
    s.draws = (s.draws && typeof s.draws === 'object') ? s.draws : {};
    s.lastDraws = (s.lastDraws && typeof s.lastDraws === 'object')
      ? s.lastDraws : null;
    s.lastResult = s.lastResult || '';
    if (kind !== 'numguess' || s.status !== 'finished')
      delete s.secret;
  }
  if (kind === 'baloot') {
    s.seed = s.seed || '';
    s.dealer = Number.isInteger(s.dealer) ? s.dealer : 0;
    s.handNo = s.handNo || 1;
    s.flipCard = s.flipCard || '';
    s.bidPasses = s.bidPasses || 0;
    s.buyer = s.buyer || '';
    s.contract = s.contract || '';
    s.trump = s.trump || '';
    s.trick = Array.isArray(s.trick) ? s.trick : [];
    s.trickCodes = Array.isArray(s.trickCodes) ? s.trickCodes : [];
    s.trickNo = s.trickNo || 0;
    s.handPoints0 = s.handPoints0 || 0;
    s.handPoints1 = s.handPoints1 || 0;
    s.lastTrick = s.lastTrick || '';
    s.project0 = s.project0 || 0;
    s.project1 = s.project1 || 0;
    s.projectName = s.projectName || '';
    s.balootTeam = Number.isInteger(s.balootTeam) ? s.balootTeam : -1;
    s.match0 = s.match0 || 0;
    s.match1 = s.match1 || 0;
    s.lastHandScore = s.lastHandScore || '';
    s.lastHandBuyerWon = !!s.lastHandBuyerWon;
  }
  if (kind === 'carrom') {
    s.discs = (Array.isArray(s.discs) ? s.discs : [])
      .filter(d => d && typeof d === 'object')
      .map((d, i) => ({ id: Number.isInteger(d.id) ? d.id : i,
        t: Number.isInteger(d.t) ? d.t : 0,
        x: Number(d.x) || 0, y: Number(d.y) || 0 }));
    s.queenPending = Number.isInteger(s.queenPending)
      ? s.queenPending : -1;
    s.shotCount = s.shotCount || 0;
    s.lastShot = (s.lastShot && typeof s.lastShot === 'object')
      ? s.lastShot : null;
  }
  return s;
}

/** حالة انتظار موحدة للدعوة/القبولات. */
export function waitingState(players, host, accepted, extra = {}) {
  const codes = playerCodes(players);
  return canonicalizeState(extra.kind || 'tictactoe', {
    v:2, seq: extra.seq || 1, status:'waiting', phase:'waiting',
    round: extra.round || 1, starterIndex:0, turnIndex:0,
    winnerCode:null, draw:false, scores: zeroScores(players),
    accepted: accepted && accepted.length ? accepted : [host || codes[0]],
    ...(extra.wordLength ? { wordLength: extra.wordLength,
      len: extra.wordLength, wordHash: extra.wordHash || '' } : {}),
  }, players, extra.gameId || '');
}

/** إثراء حركة بالأشكال المزدوجة قبل إرسالها على السلك. */
export function canonicalMove(kind, moveIn, myHand) {
  const move = { ...(moveIn || {}) };
  if (kind === 'memory') {
    if (move.cell == null && move.index != null) move.cell = move.index;
    if (move.index == null && move.cell != null) move.index = move.cell;
  }
  if (kind === 'huroof' && !move.action) {
    // صيغة الحركة الموحدة {action:'pick'|'answer'|'judge'|'timeout',...}
    move.action = move.timeout ? 'timeout'
      : typeof move.correct === 'boolean' ? 'judge'
      : Number.isInteger(move.choice) ? 'answer' : 'pick';
  }
  if (move.hash && !move.commit) move.commit = move.hash;
  if (move.commit && !move.hash) move.hash = move.commit;
  if (kind === 'baloot' && move.card && typeof move.card === 'object')
    move.card = handStrings('baloot', [move.card])[0];
  if (kind === 'colorcards' && move.play) {
    const card = (myHand || []).find(c =>
      c.id === move.play || cardFace(c) === move.play);
    if (card) { move.playId = card.id; move.play = cardFace(card); }
    else if (isValidCardFace(move.play)) move.playId = move.playId || '';
    const cur = move.chosenColor || move.color || '';
    if (cur) {
      move.chosenColor = CARD_LETTER[cur] || cur;
      move.color = CARD_NAME[move.chosenColor] || cur;
    }
  }
  if (kind === 'okey') {
    if (move.drawPile) move.draw = 'pile';
    if (move.takeDiscard) move.draw = 'discard';
    if (move.draw === 'pile') move.drawPile = true;
    if (move.draw === 'discard') move.takeDiscard = true;
    const findTile = v => (myHand || []).find(t =>
      t.id === v || tileFaceStr(t) === v);
    if (move.discard && typeof move.discard === 'string') {
      const t = findTile(move.discard);
      if (t) { move.discardId = t.id; move.discard = tileFaceStr(t); }
    }
    if (move.finish) {
      const f = typeof move.finish === 'string'
        ? { discard: move.finish } : { ...move.finish };
      const t = findTile(f.discardId || f.discard);
      if (t) { f.discardId = t.id; f.discard = tileFaceStr(t); }
      move.finish = f;
      move.finishTile = f.discard;
    }
  }
  return move;
}

// ---------- إنشاء حالة لعبة (المضيف) ----------
export function createGameState(kind, players, opts = {}) {
  const codes = playerCodes(players);
  const seed = opts.seed || randomSeed();
  const starterIndex = (((opts.starterIdx != null
      ? opts.starterIdx : opts.starterIndex) || 0) % codes.length
    + codes.length) % codes.length;
  const state = {
    v:2, gameId: opts.gameId || '', kind,
    seq: opts.seq || 1, status:'playing', phase:'playing',
    round: opts.round || 1, starterIndex, turnIndex: starterIndex,
    winnerCode:null, draw:false, scores: zeroScores(players),
    message:'', accepted: [...codes],
  };
  const priv = {};
  const rng = seededRng(seed + ':' + kind);
  const deckObjects = (order, build) => order
    ? order.map((x, i) => (x && typeof x === 'object')
        ? x : (kind === 'okey'
            ? tileObject(x, 'd' + i + '-' + x)
            : cardObject(x, 'd' + i + '-' + x)))
    : shuffled(build(), rng);
  switch (kind) {
    case 'tictactoe':
      state.board = Array(9).fill('');
      break;
    case 'connect4':
      state.board = Array(C4_COLS * C4_ROWS).fill('');
      break;
    case 'rps':
      state.rpsRound = 1;
      state.commits = {}; state.reveals = {}; state.lastRound = null;
      break;
    case 'memory':
      state.seed = seed;
      state.matched = []; state.flipped = [];
      state.pairs = zeroScores(players);
      state.revealUntil = 0;
      break;
    case 'quiz': {
      const questions = opts.questionIds && opts.bank
        ? opts.questionIds.map(id =>
            opts.bank.questions.find(q => q.id === id)).filter(Boolean)
        : quizPickQuestions(opts.bank, seed, opts.category);
      state.bankVersion = (opts.bank && opts.bank.bankVersion)
        || QUIZ_BANK_VERSION;
      state.category = opts.category || 'all';
      state.seed = seed;
      state.questionIds = opts.questionIds
        || questions.map(q => q.id);
      state.qIndex = 0;
      state.phase = 'question';
      state.deadline = opts.deadline
        || (opts.now || Date.now()) + QUIZ_SECONDS * 1000;
      state.commits = {}; state.reveals = {}; state.answered = [];
      priv.questions = questions;
      break;
    }
    case 'wordguess': {
      let word = normalizeArabicWord(opts.word || '');
      if (!isValidGuessWord(word))
        word = normalizeArabicWord(
          WORDGUESS_WORDS[Math.floor(rng() * WORDGUESS_WORDS.length)]);
      priv.word = word;
      state.host = codes[0];
      state.wordLength = [...word].length;
      state.wordHash = sha256HexSync(word);
      state.guessed = []; state.wrong = [];
      state.revealed = '_'.repeat(state.wordLength);
      state.turnIndex = codes.length > 1 ? 1 : 0;
      break;
    }
    case 'dice':
      state.positions = zeroScores(players);
      state.turnCount = 0;
      state.commit = null;
      state.lastRoll = null;
      break;
    case 'colorcards': {
      const deck = deckObjects(opts.deckOrder, buildColorDeck);
      priv.hands = {}; priv.deck = deck; priv.discard = [];
      for (const c of codes) priv.hands[c] = priv.deck.splice(0, 7);
      let top = priv.deck.shift();
      while (top && top.color === 'wild') {
        priv.deck.push(top); top = priv.deck.shift();
      }
      priv.discard.push(top);
      state.topCard = cardFace(top);
      state.discardTop = top;
      state.currentColor = top.color;
      state.direction = 1;
      state.counts = Object.fromEntries(codes.map(c => [c, 7]));
      state.drawnPending = false;
      state.deckCount = priv.deck.length;
      state.calledLast = [];
      break;
    }
    case 'okey': {
      const tiles = deckObjects(opts.deckOrder, buildOkeyTiles);
      let indicator = tiles.shift();
      while (indicator && isFalseJoker(indicator)) {
        tiles.push(indicator); indicator = tiles.shift();
      }
      priv.hands = {}; priv.deck = tiles; priv.discardPile = [];
      const starter = codes[starterIndex];
      for (const c of codes)
        priv.hands[c] = priv.deck.splice(0, c === starter ? 15 : 14);
      state.indicatorTile = tileFaceStr(indicator);
      state.indicator = indicator;
      state.phase = 'discard';
      state.discardTopTile = null;
      state.discards = codes.map(() => []);
      state.counts = Object.fromEntries(
        codes.map(c => [c, priv.hands[c].length]));
      state.pileCount = priv.deck.length;
      state.penalties = zeroScores(players);
      state.gostermeCode = null;
      state.discardCount = 0;
      state.finishInfo = null;
      break;
    }
    default:
      if (!createNewGame(kind, state, priv, codes, opts, rng, seed))
        return null;
  }
  return { state: canonicalizeState(kind, state, players, opts.gameId),
    private: priv };
}

const finish = (state, winner, message) => {
  state.status = 'finished';
  state.winnerCode = winner === 'draw' ? null : winner;
  state.draw = winner === 'draw';
  if (message) state.message = message;
  return state;
};

// ---------- تطبيق حركة (تحقق كامل؛ يعيد null إن غير صحيحة) ----------
export function applyGameMove(kind, stateIn, players, actor, moveIn,
    privIn, now = Date.now(), action = 'move') {
  if (!stateIn || !moveIn) return null;
  const codes = playerCodes(players);
  if (!codes.includes(actor)) return null;
  const state = canonicalizeState(kind, stateIn, players,
    stateIn.gameId);
  if (state.status !== 'playing') return null;
  const move = canonicalMove(kind, moveIn,
    privIn && privIn.hands ? privIn.hands[actor] : null);
  const priv = privIn ? clone(privIn) : {};
  const done = () => {
    state.seq = (state.seq || 1) + 1;
    return { state: canonicalizeState(kind, state, players,
      state.gameId), private: priv };
  };
  const setTurn = code => { state.turnIndex = codes.indexOf(code); };

  if (kind === 'tictactoe' || kind === 'connect4') {
    if (state.turnCode !== actor) return null;
    const mark = state.marks[actor];
    if (kind === 'tictactoe') {
      const cell = move.cell;
      if (!Number.isInteger(cell) || cell < 0 || cell > 8
          || state.board[cell]) return null;
      state.board[cell] = mark;
      const w = tictactoeWinner(state.board);
      if (w) {
        state.line = w.line;
        return done(finish(state,
          w.mark === 'draw' ? 'draw' : actor,
          w.mark === 'draw' ? 'تعادل 🤝' : 'فاز صاحب ' + mark));
      }
    } else {
      const row = connect4DropRow(state.board, move.col);
      if (row < 0) return null;
      state.board[row * C4_COLS + move.col] = mark;
      state.lastCell = row * C4_COLS + move.col;
      const w = connect4Winner(state.board);
      if (w) {
        state.line = w.line;
        return done(finish(state,
          w.mark === 'draw' ? 'draw' : actor,
          w.mark === 'draw' ? 'تعادل 🤝' : 'أربع في صف 🎉'));
      }
    }
    setTurn(nextCode(players, actor));
    return done();
  }

  if (kind === 'memory') {
    const layout = memoryLayout(state.seed);
    if (move.flipBack || move.hide) {
      if (state.flipped.length !== 2 || now < state.revealUntil)
        return null;
      if (layout[state.flipped[0]] === layout[state.flipped[1]])
        return null;
      state.flipped = []; state.revealUntil = 0;
      setTurn(nextCode(players, state.turnCode));
      return done();
    }
    if (state.turnCode !== actor || state.flipped.length >= 2)
      return null;
    const i = move.index;
    if (!Number.isInteger(i) || i < 0 || i > 15
        || state.matched.includes(i) || state.flipped.includes(i))
      return null;
    state.flipped.push(i);
    if (state.flipped.length === 2) {
      const [a, b] = state.flipped;
      if (layout[a] === layout[b]) {
        state.matched.push(a, b);
        state.pairs[actor] = (state.pairs[actor] || 0) + 1;
        state.flipped = [];
        if (state.matched.length === 16) {
          const best = Math.max(...codes.map(c => state.pairs[c] || 0));
          const winners = codes.filter(c => (state.pairs[c] || 0) === best);
          return done(finish(state,
            winners.length === 1 ? winners[0] : 'draw',
            'انتهت اللوحة 🧠'));
        }
      } else {
        state.revealUntil = now + 1200;
      }
    }
    return done();
  }

  if (kind === 'rps') {
    if (action === 'commit' || (move.hash && action !== 'reveal')) {
      const hash = move.hash || '';
      if (!/^[0-9a-f]{64}$/.test(hash) || state.commits[actor])
        return null;
      if (move.round != null && move.round !== state.rpsRound)
        return null;
      state.commits[actor] = hash;
      return done();
    }
    if (action === 'reveal' || move.choice) {
      if (!RPS_CHOICES.includes(move.choice)
          || state.reveals[actor]
          || state.commits[actor] !== rpsCommitHashSync(
              move.choice, move.salt || '')) return null;
      state.reveals[actor] = move.choice;
      if (Object.keys(state.reveals).length >= 2) {
        const [a, b] = codes;
        const w = rpsRoundWinner(state.reveals[a], state.reveals[b]);
        const winner = w === 0 ? 'draw' : w === 1 ? a : b;
        state.lastRound = { round: state.rpsRound,
          choices: { ...state.reveals }, winner };
        if (winner !== 'draw')
          state.roundWins[winner] = (state.roundWins[winner] || 0) + 1;
        state.commits = {}; state.reveals = {};
        if (winner !== 'draw'
            && state.roundWins[winner] >= RPS_TARGET_WINS)
          return done(finish(state, winner, 'فاز بالأفضل من خمس ✊'));
        state.rpsRound++;
      }
      return done();
    }
    return null;
  }

  if (kind === 'quiz') {
    const host = codes[0];
    if (action === 'commit' || (move.hash && action !== 'reveal'
        && !move.reveal && !move.next)) {
      if (state.phase !== 'question' || state.commits[actor]
          || !/^[0-9a-f]{64}$/.test(move.hash || '')) return null;
      if (move.qIndex != null && move.qIndex !== state.qIndex)
        return null;
      state.commits[actor] = move.hash;
      return done();
    }
    if (action === 'reveal' && move.answer != null) {
      if (state.phase !== 'question' || state.reveals[actor] != null
          || ![0,1,2,3].includes(move.answer)) return null;
      if (Object.keys(state.commits).length < codes.length
          && now < state.deadline) return null;
      if (state.commits[actor] !== quizCommitHashSync(
          move.answer, move.salt || '')) return null;
      state.reveals[actor] = move.answer;
      return done();
    }
    if (actor !== host) return null;
    if (move.reveal) {
      if (state.phase !== 'question') return null;
      if (Object.keys(state.reveals).length < codes.length
          && now <= state.deadline + 2000) return null;
      const q = (priv.questions || [])[state.qIndex];
      if (!q) return null;
      const choices = {}, gained = {};
      for (const c of codes) {
        const a = state.reveals[c];
        choices[c] = a != null ? a : null;
        gained[c] = a === q.answer ? QUIZ_POINTS : 0;
        state.scores[c] = (state.scores[c] || 0) + gained[c];
      }
      state.phase = 'reveal';
      state.reveal = { correctChoice: q.answer, choices, gained };
      state.revealAt = now;
      state.revealUntil = now + 5000;
      return done();
    }
    if (move.next) {
      if (state.phase !== 'reveal') return null;
      state.qIndex++;
      state.commits = {}; state.reveals = {}; state.answered = [];
      state.reveal = null; state.correct = -1;
      if (state.qIndex >= state.questionIds.length) {
        const best = Math.max(...codes.map(c => state.scores[c] || 0));
        const winners = codes.filter(c => (state.scores[c] || 0) === best);
        return done(finish(state,
          winners.length === 1 ? winners[0] : 'draw',
          'انتهت المسابقة ❓'));
      }
      state.phase = 'question';
      state.deadline = now + QUIZ_SECONDS * 1000;
      return done();
    }
    return null;
  }

  if (kind === 'wordguess') {
    const host = state.hostCode || codes[0];
    if (actor === host || state.turnCode !== actor) return null;
    const letter = normalizeArabicWord(move.letter);
    if (!ARABIC_LETTER.test(letter) || state.guessed.includes(letter)
        || state.wrong.includes(letter)) return null;
    const word = priv.word || '';
    if (!word) return null;
    state.guessed.push(letter);
    if (word.includes(letter)) {
      state.revealed = [...word].map((ch, i) =>
        ch === letter ? ch : state.revealed[i]).join('');
      state.scores[actor] = (state.scores[actor] || 0) + 10;
      state.message = 'أحسنت! حرف «' + letter + '» موجود';
      if (!state.revealed.includes('_')) {
        state.scores[actor] += 50;
        state.revealedWord = word;
        return done(finish(state, actor, 'خُمّنت الكلمة 🎉'));
      }
    } else {
      state.wrong.push(letter);
      state.message = 'لا يوجد حرف «' + letter + '»';
      if (state.wrong.length >= WORDGUESS_MAX_WRONG) {
        state.revealedWord = word;
        return done(finish(state, host, 'انتهت المحاولات الست'));
      }
    }
    let turn = nextCode(players, actor);
    if (turn === host) turn = nextCode(players, turn);
    setTurn(codes.length > 2 ? turn : actor);
    return done();
  }

  if (kind === 'dice') {
    if (state.turnCode !== actor) return null;
    if (action === 'commit' || (move.hash && action !== 'reveal')) {
      if (state.commit || !/^[0-9a-f]{64}$/.test(move.hash || ''))
        return null;
      state.commit = { code: actor, hash: move.hash };
      return done();
    }
    if (action === 'reveal' || move.nonce) {
      if (!state.commit || state.commit.code !== actor
          || state.commit.hash !== diceCommitHashSync(move.nonce || ''))
        return null;
      const value = diceValue(state.gameId, state.turnCount, actor,
        move.nonce);
      state.lastRoll = { code: actor, value };
      state.positions[actor] = Math.min(DICE_TARGET,
        (state.positions[actor] || 0) + value);
      state.commit = null;
      state.turnCount++;
      if (state.positions[actor] >= DICE_TARGET)
        return done(finish(state, actor, 'وصل إلى 50 🎲'));
      if (value !== 6) setTurn(nextCode(players, actor));
      return done();
    }
    return null;
  }

  if (kind === 'colorcards') {
    if (!priv.hands) return null;
    const hand = priv.hands[actor] || [];
    if (move.callLast) {
      if (hand.length > 2) return null;
      if (!state.calledLast.includes(actor))
        state.calledLast.push(actor);
      state.message = 'بطاقة أخيرة! 🃏';
      return done();
    }
    if (state.turnCode !== actor) return null;
    const advance = (step = 1) =>
      setTurn(nextCode(players, actor, step * state.direction));
    const syncCounts = () => {
      state.counts = Object.fromEntries(codes.map(c =>
        [c, (priv.hands[c] || []).length]));
      state.deckCount = priv.deck.length;
    };
    const drawCards = (code, n) => {
      for (let i = 0; i < n; i++) {
        if (!priv.deck.length) {
          const top = priv.discard.pop();
          priv.deck = shuffled(priv.discard, seededRng(randomSeed()));
          priv.discard = [top];
        }
        if (priv.deck.length) priv.hands[code].push(priv.deck.shift());
      }
    };
    if (move.draw) {
      if (state.drawnPending) return null;
      drawCards(actor, 1);
      state.drawnPending = true;
      state.drawnByCode = actor;
      priv.drawnCardId = hand.at(-1)?.id || null;
      priv.drawnCard = cardFace(hand.at(-1));
      state.message = 'سحب بطاقة';
      syncCounts();
      return done();
    }
    if (move.pass) {
      if (!state.drawnPending || state.drawnByCode !== actor)
        return null;
      state.drawnPending = false; state.drawnByCode = null;
      priv.drawnCardId = null; priv.drawnCard = null;
      state.message = 'مرّر الدور';
      advance(1); syncCounts();
      return done();
    }
    if (move.play) {
      let idx = hand.findIndex(c => c.id === move.playId
        && cardFace(c) === move.play);
      if (idx < 0) idx = hand.findIndex(c => cardFace(c) === move.play);
      if (idx < 0) return null;
      const card = hand[idx];
      if (state.drawnPending && priv.drawnCardId
          && priv.drawnCardId !== card.id
          && priv.drawnCard !== cardFace(card)) return null;
      if (state.drawnPending && !priv.drawnCardId && priv.drawnCard
          && priv.drawnCard !== cardFace(card)) return null;
      if (!cardPlayable(card, state.topCard, state.currentColor))
        return null;
      const chosen = move.color;
      if (card.color === 'wild' && !CARD_COLORS.includes(chosen))
        return null;
      hand.splice(idx, 1);
      priv.discard.push(card);
      state.topCard = cardFace(card);
      state.discardTop = card;
      state.currentColor = card.color === 'wild' ? chosen : card.color;
      state.drawnPending = false; state.drawnByCode = null;
      priv.drawnCardId = null; priv.drawnCard = null;
      state.message = 'لعب ' + cardFace(card);
      if (!hand.length) {
        const gained = codes.filter(c => c !== actor)
          .reduce((s, c) => s + (priv.hands[c] || [])
            .reduce((t, c2) => t + cardPoints(c2), 0), 0);
        state.scores[actor] = (state.scores[actor] || 0) + gained;
        state.gained = gained;
        syncCounts();
        return done(finish(state, actor, 'تخلّص من بطاقاته 🃏'));
      }
      if (hand.length === 1 && !state.calledLast.includes(actor)) {
        drawCards(actor, 2);
        state.message += ' — لم ينادِ «بطاقة أخيرة» فسحب بطاقتين';
      }
      if (hand.length > 1)
        state.calledLast = state.calledLast.filter(c => c !== actor);
      if (card.value === 'skip') advance(2);
      else if (card.value === 'reverse') {
        state.direction *= -1;
        advance(codes.length === 2 ? 2 : 1);
      } else if (card.value === '+2' || card.value === '+4') {
        const victim = nextCode(players, actor, state.direction);
        drawCards(victim, card.value === '+2' ? 2 : 4);
        advance(2);
      } else advance(1);
      syncCounts();
      return done();
    }
    return null;
  }

  if (kind === 'okey') {
    if (!priv.hands) return null;
    const hand = priv.hands[actor] || [];
    const actorIdx = codes.indexOf(actor);
    const syncCounts = () => {
      state.counts = Object.fromEntries(codes.map(c =>
        [c, (priv.hands[c] || []).length]));
      state.pileCount = priv.deck.length;
    };
    if (move.gosterme) {
      if (state.gostermeCode || state.discardCount > 0) return null;
      if (!hand.some(t => tileFaceStr(t) === state.indicatorTile))
        return null;
      state.gostermeCode = actor;
      state.message = 'gösterme: أظهر قطعة المؤشر (+50)';
      return done();
    }
    if (state.turnCode !== actor) return null;
    if (move.drawPile || move.takeDiscard) {
      if (state.phase !== 'draw') return null;
      if (move.takeDiscard) {
        const prevIdx = (actorIdx - 1 + codes.length) % codes.length;
        const pile = state.discards[prevIdx];
        if (!pile.length) return null;
        const face = pile.pop();
        const tile = (priv.discardPile || []).length
          && tileFaceStr(priv.discardPile.at(-1)) === face
          ? priv.discardPile.pop()
          : tileObject(face, 'd' + state.seq + '-' + face);
        hand.push(tile);
        state.message = 'أخذ المرمية';
      } else {
        if (!priv.deck.length) {
          const scores = zeroScores(players);
          if (state.gostermeCode) scores[state.gostermeCode] = 50;
          state.scores = scores;
          syncCounts();
          return done(finish(state, 'draw',
            'انتهت كومة السحب — تعادل'));
        }
        hand.push(priv.deck.shift());
        state.message = 'سحب من الكومة';
      }
      const piles = state.discards.filter(p => p.length);
      state.discardTopTile = null;
      // آخر مرمية عمومًا هي مرمية اللاعب السابق لدور السحب الحالي
      const prevIdx = (actorIdx - 1 + codes.length) % codes.length;
      const prevPile = state.discards[prevIdx];
      state.discardTopTile = prevPile.length
        ? prevPile[prevPile.length - 1] : null;
      state.phase = 'discard';
      syncCounts();
      return done();
    }
    if (move.finish) {
      if (state.phase !== 'discard') return null;
      const f = move.finish;
      let idx = hand.findIndex(t => t.id === f.discardId
        && tileFaceStr(t) === f.discard);
      if (idx < 0) idx = hand.findIndex(t =>
        tileFaceStr(t) === f.discard);
      if (idx < 0 || hand.length !== 15) return null;
      const discardTile = hand[idx];
      const rest = hand.filter((_, i) => i !== idx);
      let melds = null;
      if (Array.isArray(f.melds) && f.melds.length) {
        if (!validateOkeyFinish(hand, discardTile.id, f.melds,
            state.okeyFace)) return null;
        const byId = Object.fromEntries(rest.map(t => [t.id, t]));
        melds = f.melds.map(g => g.map(id => byId[id]));
      } else {
        melds = solveOkeyHand(rest, state.okeyFace);
        if (!melds) return null;
      }
      const pairs = melds.length === 7
        && melds.every(g => g.length === 2);
      const okeyDiscard = isOkeyTile(discardTile, state.okeyFace);
      const multiplier = (pairs ? 2 : 1) * (okeyDiscard ? 2 : 1);
      priv.hands[actor] = rest;
      state.discards[actorIdx].push(tileFaceStr(discardTile));
      state.discardTopTile = tileFaceStr(discardTile);
      state.discardCount++;
      const scores = {};
      const handSums = {};
      for (const c of codes) {
        if (c === actor) scores[c] = 100 * multiplier;
        else {
          handSums[c] = okeyHandPoints(priv.hands[c], state.okeyFace);
          scores[c] = -handSums[c] * multiplier;
        }
        if (c === state.gostermeCode) scores[c] += 50;
      }
      state.scores = scores;
      state.handSums = handSums;
      state.gained = scores[actor];
      state.finishInfo = { melds,
        meldTiles: melds.map(g => g.map(tileFaceStr)),
        discard: discardTile, discardTile: tileFaceStr(discardTile),
        pairs, okeyDiscard, multiplier };
      state.finishKind = pairs ? 'pairs' : 'melds';
      state.okeyDiscard = okeyDiscard;
      syncCounts();
      return done(finish(state, actor,
        pairs ? 'إنهاء بالأزواج çift 🎉' : 'إنهاء صحيح 🀄'));
    }
    if (move.discard) {
      if (state.phase !== 'discard' || hand.length !== 15) return null;
      let idx = hand.findIndex(t => t.id === move.discardId
        && tileFaceStr(t) === move.discard);
      if (idx < 0) idx = hand.findIndex(t =>
        tileFaceStr(t) === move.discard);
      if (idx < 0) return null;
      const [tile] = hand.splice(idx, 1);
      priv.discardPile = priv.discardPile || [];
      priv.discardPile.push(tile);
      state.discards[actorIdx].push(tileFaceStr(tile));
      state.discardTopTile = tileFaceStr(tile);
      state.discardCount++;
      state.message = 'رمى بلاطة';
      setTurn(nextCode(players, actor));
      state.phase = 'draw';
      syncCounts();
      return done();
    }
    return null;
  }

  return applyNewGame(kind, { state, priv, codes, actor, move, now,
    action, done, setTurn, players });
}

// ---------- سباق الحساب / تخمين الرقم / الرقم الأكبر ----------
// حتمية من seed بنفس Rng أندرويد (FNV-1a + mulberry32) حرفيًا.
export const MATH_QUESTIONS = 20; // 10 لكل لاعب بالتناوب
export const HIGHCARD_ROUNDS = 7;
const rngNextInt = (rng, bound) => Math.floor(rng() * bound);
/** سؤال i: {a, op(0=+,1=-,2=×), b, answer, choices[4]}. */
export function mathQuestion(seed, i) {
  const rng = seededRng(seed + ':math:' + i);
  const op = rngNextInt(rng, 3);
  let a, b, ans;
  if (op === 2) {
    a = 2 + rngNextInt(rng, 8); b = 2 + rngNextInt(rng, 8); ans = a * b;
  } else if (op === 1) {
    a = 5 + rngNextInt(rng, 40); b = 1 + rngNextInt(rng, a - 1);
    ans = a - b;
  } else {
    a = 3 + rngNextInt(rng, 60); b = 3 + rngNextInt(rng, 60); ans = a + b;
  }
  const ch = [ans];
  const offs = [1, -1, 2, -2, 10, -10, 5, -5];
  for (let k = 0; k < offs.length && ch.length < 4; k++) {
    const v = ans + offs[(k + rngNextInt(rng, 3)) % offs.length];
    if (v < 0) continue;
    if (!ch.includes(v)) ch.push(v);
  }
  while (ch.length < 4) ch.push(ans + 3 + ch.length);
  for (let k = 3; k > 0; k--) {
    const j = rngNextInt(rng, k + 1);
    [ch[k], ch[j]] = [ch[j], ch[k]];
  }
  return { a, op, b, answer: ans, choices: ch };
}
export const mathOpSymbol = op => op === 2 ? '×' : op === 1 ? '−' : '+';
/** الرقم السري 1..100 (ثقة عائلية، التلميحات علنية). */
export const numSecret = seed =>
  1 + rngNextInt(seededRng(seed + ':numguess'), 100);
/** بطاقة 1..13 للاعب idx في الجولة r (تبدأ من 1). */
export const highCardValue = (seed, round, idx) =>
  1 + rngNextInt(seededRng(seed + ':high:' + round + ':' + idx), 13);

// ---------- بلوت (مضيف حاكم، 4 لاعبين، شركاء متقابلون) ----------
// 32 ورقة 'S7'..'CA'؛ شراء حكم/صن/بس بجولتين، مشاريع تلقائية،
// بلوت K+Q الحكم، والمباراة بالأبناط حتى 152 (BalootLogic.java).
export const BALOOT_SUITS = ['S', 'H', 'D', 'C'];
export const BALOOT_RANKS = ['7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
export const BALOOT_TARGET = 152;
export const balootSuit = card => card ? String(card).slice(0, 1) : '';
export const balootRank = card =>
  card && String(card).length >= 2 ? String(card).slice(1) : '';
export function balootStrength(card, trump) {
  const r = balootRank(card);
  if (balootSuit(card) === trump)
    return { J:8, '9':7, A:6, '10':5, K:4, Q:3, '8':2 }[r] || 1;
  return { A:8, '10':7, K:6, Q:5, J:4, '9':3, '8':2 }[r] || 1;
}
export function balootPoints(card, trump) {
  const r = balootRank(card);
  if (balootSuit(card) === trump && r === 'J') return 20;
  if (balootSuit(card) === trump && r === '9') return 14;
  return { A:11, '10':10, K:4, Q:3, J:2 }[r] || 0;
}
/** الأوراق القانونية: اتبع النوع، وإلا اقطع بالحكم إن عندك. */
export function balootLegal(hand, trick, trump) {
  if (!trick || !trick.length) return [...hand];
  const lead = balootSuit(trick[0]);
  const follow = hand.filter(c => balootSuit(c) === lead);
  if (follow.length) return follow;
  if (trump) {
    const cut = hand.filter(c => balootSuit(c) === trump);
    if (cut.length) return cut;
  }
  return [...hand];
}
/** قيمة أعلى مشروع باليد: سرا 20، خمسين 50، مية 100، أربع مية 400. */
export function balootProjectValue(hand, sun) {
  let best = 0;
  for (const s of BALOOT_SUITS) {
    const has = BALOOT_RANKS.map(r => hand.includes(s + r));
    let run = 0;
    for (let i = 0; i <= 8; i++) {
      if (i < 8 && has[i]) { run++; continue; }
      if (run === 3) best = Math.max(best, 20);
      if (run === 4) best = Math.max(best, 50);
      if (run >= 5) best = Math.max(best, 100);
      run = 0;
    }
  }
  for (const r of BALOOT_RANKS) {
    const n = hand.filter(c => balootRank(c) === r).length;
    if (n === 4) {
      if (sun && r === 'A') best = Math.max(best, 400);
      else if (r !== '7' && r !== '8') best = Math.max(best, 100);
    }
  }
  return best;
}
const balootPrivHand = (priv, code) =>
  handStrings('baloot', (priv.hands && priv.hands[code]) || []);
function balootDeal(state, priv, codes, seed, handNo, dealer) {
  let deck = [];
  for (const s of BALOOT_SUITS)
    for (const r of BALOOT_RANKS) deck.push(s + r);
  deck = shuffled(deck, seededRng(seed + ':baloot:' + handNo));
  priv.hands = {};
  for (const code of codes) priv.hands[code] = deck.splice(0, 5);
  const flip = deck.shift();
  priv.deck = deck;
  state.phase = 'bid1';
  state.dealer = dealer;
  state.handNo = handNo;
  state.flipCard = flip;
  state.bidPasses = 0;
  state.buyer = '';
  state.contract = '';
  state.trump = '';
  state.trick = [];
  state.trickCodes = [];
  state.trickNo = 0;
  state.handPoints0 = 0;
  state.handPoints1 = 0;
  state.lastTrick = '';
  state.counts = Object.fromEntries(codes.map(c => [c, 5]));
  state.turnIndex = (dealer + 1) % 4;
}
function balootStartPlay(state, priv, codes, buyer, contract, trump) {
  const deck = [...(priv.deck || [])];
  for (const code of codes) {
    const hand = balootPrivHand(priv, code);
    if (code === buyer) hand.push(state.flipCard);
    while (hand.length < 8) hand.push(deck.shift());
    priv.hands[code] = hand;
  }
  priv.deck = deck;
  const sun = contract === 'sun';
  const proj = [0, 0], projName = ['', ''];
  codes.forEach((code, i) => {
    const v = balootProjectValue(balootPrivHand(priv, code), sun);
    if (v > proj[i % 2]) {
      proj[i % 2] = v;
      projName[i % 2] = v >= 400 ? 'أربع مية' : v >= 100 ? 'مية'
        : v >= 50 ? 'خمسين' : v >= 20 ? 'سرا' : '';
    }
  });
  if (proj[0] === proj[1]) { proj[0] = 0; proj[1] = 0; }
  else if (proj[0] > proj[1]) proj[1] = 0;
  else proj[0] = 0;
  state.project0 = proj[0];
  state.project1 = proj[1];
  state.projectName = proj[0] > 0 ? projName[0] : projName[1];
  let balootTeam = -1;
  if (!sun) codes.forEach((code, i) => {
    const h = balootPrivHand(priv, code);
    if (h.includes(trump + 'K') && h.includes(trump + 'Q'))
      balootTeam = i % 2;
  });
  state.balootTeam = balootTeam;
  state.phase = 'play';
  state.buyer = buyer;
  state.contract = contract;
  state.trump = trump;
  state.counts = Object.fromEntries(codes.map(c => [c, 8]));
  state.turnIndex = ((state.dealer || 0) + 1) % 4;
}

// ---------- كيرم (مضيف حاكم، فيزياء حتمية CarromLogic.java) ----------
// إحداثيات 0..100 (y للأسفل). اللاعب 0 يضرب من الأسفل (y=84)
// للأعلى، واللاعب 1 من الأعلى (y=16) للأسفل. t: 0 أبيض، 1 أسود
// (10)، 2 ملكة (50 وتُغطّى بقرص في الضربة التالية). إسقاط قرص
// يُبقي الدور، وسقوط المضرب خطأ (−10 ويمر الدور).
export const CARROM = {
  board: 100, coinR: 1.9, strikerR: 2.6, pocketR: 5.2,
  baseY0: 84, baseY1: 16, minX: 22, maxX: 78,
  queenPoints: 50, coinPoints: 10, foulPenalty: 10,
};
const carromRound2 = v => Math.round(v * 100) / 100;
const carromClamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
export function carromInitialDiscs() {
  const out = [{ id:0, t:2, x:50, y:50 }]; // الملكة
  let id = 1;
  for (let ring = 0; ring < 2; ring++) {
    const r = ring === 0 ? 4.6 : 9.0;
    for (let i = 0; i < 6; i++) {
      const a = Math.PI * 2 * i / 6 + ring * Math.PI / 6;
      out.push({ id: id++, t: (i + ring) % 2,
        x: carromRound2(50 + r * Math.cos(a)),
        y: carromRound2(50 + r * Math.sin(a)) });
    }
  }
  return out;
}
/**
 * محاكاة حتمية (dt ثابت، احتكاك، تصادم مرن، ارتداد جدران، جيوب
 * الزوايا). angle بالدرجات (0=+x، ‏-90=للأعلى).
 * تعيد {discs:[{id,t,x,y}] الباقية، pocketed:[أنواع المسقطة]،
 * strikerPocketed، frames:[[x,y,...]...]} — إطارات الحركة للمضرب
 * ثم الأقراص بترتيب الإدخال، و-999 للمسقط.
 */
export function carromSimulate(coins, playerIdx, strikerX, angleDeg,
    power) {
  const radius = d => d.t === 3 ? CARROM.strikerR : CARROM.coinR;
  const mass = d => d.t === 3 ? 1.6 : 1.0;
  const striker = { id:-1, t:3,
    x: carromClamp(strikerX, CARROM.minX, CARROM.maxX),
    y: playerIdx === 0 ? CARROM.baseY0 : CARROM.baseY1,
    vx:0, vy:0, pocketed:false };
  const speed = 30 + carromClamp(power, 0, 100) * 1.05;
  const rad = angleDeg * Math.PI / 180;
  striker.vx = speed * Math.cos(rad);
  striker.vy = speed * Math.sin(rad);
  const all = [striker, ...coins.map(c => ({
    id:c.id, t:c.t, x:c.x, y:c.y, vx:0, vy:0, pocketed:false }))];
  const frameOf = () => all.flatMap(d =>
    d.pocketed ? [-999, -999] : [d.x, d.y]);
  const frames = [];
  const dt = 1 / 240, friction = 26;
  const corners = [[0,0], [100,0], [0,100], [100,100]];
  for (let step = 0; step < 240 * 14; step++) {
    const moving = all.some(d => !d.pocketed
      && Math.hypot(d.vx, d.vy) > 0.01);
    if (!moving && step > 0) break;
    if (step % 6 === 0) frames.push(frameOf());
    for (const d of all) {
      if (d.pocketed) continue;
      d.x += d.vx * dt;
      d.y += d.vy * dt;
      const sp = Math.hypot(d.vx, d.vy);
      if (sp > 0) {
        const ns = Math.max(0, sp - friction * dt);
        d.vx *= ns / sp; d.vy *= ns / sp;
        if (ns < 0.6) { d.vx = 0; d.vy = 0; }
      }
      for (const [cx, cy] of corners) {
        if (Math.hypot(d.x - cx, d.y - cy) < CARROM.pocketR) {
          d.pocketed = true; d.vx = 0; d.vy = 0; break;
        }
      }
      if (d.pocketed) continue;
      const r = radius(d);
      if (d.x < r) { d.x = r; d.vx = Math.abs(d.vx) * 0.75; }
      if (d.x > CARROM.board - r) {
        d.x = CARROM.board - r; d.vx = -Math.abs(d.vx) * 0.75;
      }
      if (d.y < r) { d.y = r; d.vy = Math.abs(d.vy) * 0.75; }
      if (d.y > CARROM.board - r) {
        d.y = CARROM.board - r; d.vy = -Math.abs(d.vy) * 0.75;
      }
    }
    for (let i = 0; i < all.length; i++) {
      const a = all[i];
      if (a.pocketed) continue;
      for (let j = i + 1; j < all.length; j++) {
        const b = all[j];
        if (b.pocketed) continue;
        const dx = b.x - a.x, dy = b.y - a.y;
        const dist = Math.hypot(dx, dy);
        const min = radius(a) + radius(b);
        if (dist === 0 || dist >= min) continue;
        const nx = dx / dist, ny = dy / dist;
        const overlap = (min - dist) / 2;
        a.x -= nx * overlap; a.y -= ny * overlap;
        b.x += nx * overlap; b.y += ny * overlap;
        const vn = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
        if (vn >= 0) continue;
        const imp = -(1 + 0.92) * vn / (1 / mass(a) + 1 / mass(b));
        a.vx -= imp / mass(a) * nx;
        a.vy -= imp / mass(a) * ny;
        b.vx += imp / mass(b) * nx;
        b.vy += imp / mass(b) * ny;
      }
    }
  }
  frames.push(frameOf());
  const pocketed = [], discs = [];
  let strikerPocketed = false;
  for (const d of all) {
    if (d.t === 3) strikerPocketed = d.pocketed;
    else if (d.pocketed) pocketed.push(d.t);
    else discs.push({ id:d.id, t:d.t,
      x: carromRound2(d.x), y: carromRound2(d.y) });
  }
  return { discs, pocketed, strikerPocketed, frames };
}
function carromSearchAim(coins, playerIdx, fallback) {
  const baseY = playerIdx === 0 ? CARROM.baseY0 : CARROM.baseY1;
  const pockets = [[2,2], [98,2], [2,98], [98,98]];
  const candidates = [fallback];
  for (const coin of coins) for (const [px, py] of pockets) {
    const dx = coin.x - px, dy = coin.y - py;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) continue;
    const gx = coin.x + dx / dist * (CARROM.coinR + CARROM.strikerR);
    const gy = coin.y + dy / dist * (CARROM.coinR + CARROM.strikerR);
    if (playerIdx === 0 && gy > baseY - 4) continue;
    if (playerIdx === 1 && gy < baseY + 4) continue;
    for (const sxOff of [0, -6, 6]) {
      const sx = carromClamp(gx + sxOff, CARROM.minX, CARROM.maxX);
      const ang = Math.atan2(gy - baseY, gx - sx) * 180 / Math.PI;
      const sin = Math.sin(ang * Math.PI / 180);
      if (playerIdx === 0 && sin > -0.2) continue;
      if (playerIdx === 1 && sin < 0.2) continue;
      const travel = Math.hypot(gx - sx, gy - baseY);
      for (const pf of [0.85, 1.15]) {
        const power = carromClamp(
          (28 + travel * 0.85 + dist * 0.35) * pf, 25, 98);
        candidates.push([sx, ang, power]);
      }
    }
  }
  let best = null, bestScore = -1e18;
  for (const cand of candidates) {
    const shot = carromSimulate(coins, playerIdx,
      cand[0], cand[1], cand[2]);
    let score = 0;
    for (const t of shot.pocketed) score += t === 2 ? 45 : 100;
    if (shot.strikerPocketed) score -= 160;
    for (const d of shot.discs) {
      const nearest = Math.min(...pockets.map(([px, py]) =>
        Math.hypot(d.x - px, d.y - py)));
      score -= nearest * 0.15;
    }
    if (score > bestScore) { bestScore = score; best = cand; }
  }
  return best;
}
/** تصويب الروبوت: {strikerX, angle, power} مع خطأ حسب الصعوبة. */
export function carromBotAim(coins, playerIdx, medium, rng) {
  const baseY = playerIdx === 0 ? CARROM.baseY0 : CARROM.baseY1;
  const pockets = [[2,2], [98,2], [2,98], [98,98]];
  let bestScore = -1e18;
  let best = [50, playerIdx === 0 ? -90 : 90, 55];
  for (const coin of coins) for (const [px, py] of pockets) {
    const dx = coin.x - px, dy = coin.y - py;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) continue;
    const gx = coin.x + dx / dist * (CARROM.coinR + CARROM.strikerR);
    const gy = coin.y + dy / dist * (CARROM.coinR + CARROM.strikerR);
    if (playerIdx === 0 && gy > baseY - 4) continue;
    if (playerIdx === 1 && gy < baseY + 4) continue;
    const sx = carromClamp(gx, CARROM.minX, CARROM.maxX);
    const ang = Math.atan2(gy - baseY, gx - sx) * 180 / Math.PI;
    const sin = Math.sin(ang * Math.PI / 180);
    if (playerIdx === 0 && sin > -0.2) continue;
    if (playerIdx === 1 && sin < 0.2) continue;
    const travel = Math.hypot(gx - sx, gy - baseY);
    const score = -dist - travel * 0.4 + (coin.t === 2 ? 18 : 0)
      - Math.abs(gx - sx) * 1.2;
    if (score > bestScore) {
      bestScore = score;
      best = [sx, ang,
        carromClamp(28 + travel * 0.85 + dist * 0.35, 30, 95)];
    }
  }
  const searched = carromSearchAim(coins, playerIdx, best);
  if (searched) {
    const err = medium ? 0.9 : 2.6;
    searched[1] += (rng() * 2 - 1) * err;
    searched[2] = carromClamp(searched[2]
      * (1 + (rng() * 2 - 1) * (medium ? 0.05 : 0.18)), 10, 100);
    return { strikerX: searched[0], angle: searched[1],
      power: searched[2] };
  }
  best[1] += (rng() * 2 - 1) * (medium ? 1.4 : 3.2);
  best[2] = carromClamp(best[2]
    * (1 + (rng() * 2 - 1) * (medium ? 0.08 : 0.3)), 10, 100);
  best[0] = carromClamp(best[0]
    + (rng() * 2 - 1) * (medium ? 0.6 : 2.5),
    CARROM.minX, CARROM.maxX);
  return { strikerX: best[0], angle: best[1], power: best[2] };
}

// ---------- ألعاب إضافية (نفس المخطط الموحد v2) ----------
// gomoku/snakes/checkers/chess/ludo/race2048/battleship: يتحقق كل
// طرف. dominoes/sudoku/crossword/drawguess: مضيف حاكم (أيدٍ/حلول
// خاصة عنده). الشطرنج: حركات قانونية كاملة عدا التبييت والأسر
// بالتجاوز، والترقية تلقائيًا لوزير (موثق). لودو مبسط: قطعتان.
export const SNAKES_LADDERS = { 2:38,4:14,9:31,21:42,28:84,36:44,
  51:67,71:91,80:100 };
export const SNAKES_SNAKES = { 16:6,47:26,49:11,56:53,62:19,64:60,
  87:24,93:73,95:75,98:78 };
export const OUTSIDER_BANK_VERSION = 1;
export const OUTSIDER_BANK = {
  food: { label:'طعام', words:["تفاحة", "موز", "برتقال", "عنب", "بطيخ", "خبز", "جبن", "بيض", "حليب", "عسل", "تمر", "زيتون", "بطاطس", "طماطم", "خيار", "جزر", "بصل", "ثوم", "ليمون", "فراولة"] },
  animals: { label:'حيوانات', words:["أسد", "نمر", "فيل", "زرافة", "حصان", "جمل", "قطة", "كلب", "أرنب", "ثعلب", "ذئب", "دب", "قرد", "غزال", "صقر", "بطة", "دجاجة", "سمكة", "فراشة", "نحلة"] },
  places: { label:'أماكن', words:["مدرسة", "مستشفى", "سوق", "حديقة", "مكتبة", "مسجد", "مطار", "محطة", "مزرعة", "شاطئ", "جبل", "صحراء", "مدينة", "قرية", "متحف", "ملعب", "مطعم", "فندق", "جامعة", "ميناء"] },
  jobs: { label:'مهن', words:["طبيب", "معلم", "مهندس", "طباخ", "نجار", "حداد", "مزارع", "صياد", "رسام", "كاتب", "سائق", "ممرض", "شرطي", "خباز", "حلاق", "كهربائي", "سباك", "مصور", "ممثل", "قاضي"] },
  things: { label:'أشياء', words:["كرسي", "طاولة", "باب", "نافذة", "ساعة", "هاتف", "كتاب", "قلم", "حقيبة", "مفتاح", "مرآة", "سرير", "مصباح", "مظلة", "نظارة", "حذاء", "قبعة", "سيارة", "دراجة", "طائرة"] },
  nature: { label:'طبيعة', words:["شمس", "قمر", "نجمة", "سحابة", "مطر", "ثلج", "نهر", "بحر", "شجرة", "زهرة", "وردة", "عشب", "رمل", "حجر", "نار", "هواء", "برق", "رعد", "ضباب", "جزيرة"] },
};
export const DRAW_WORDS = ['شمس','قمر','بيت','شجرة','سيارة','سمكة',
  'طائرة','كتاب','زهرة','جمل','سفينة','نجمة','تفاحة','باب','كرسي',
  'حصان','فراشة','مظلة','ساعة','جسر'];
const CROSS_TEMPLATES = [
  { rows:['سلام#','م####','ا#قمر','ء####','##نور'],
    clues:['أفقي: تحية (سلام)','أفقي: يضيء الليل (قمر)',
      'أفقي: عكس الظلام (نور)','عمودي: فوقنا أزرق (سماء)'] },
  { rows:['شمس##','ج####','ر#بحر','ة####','#####'],
    clues:['أفقي: تشرق صباحًا (شمس)','أفقي: ماء واسع (بحر)',
      'عمودي: لها أغصان وأوراق (شجرة)'] },
];
const SUDOKU_PUZZLE =
  '530070000600195000098000060800060003400803001700020006060000280000419005000080079';
const SUDOKU_SOLUTION =
  '534678912672195348198342567859761423426853791713924856961537284287419635345286179';

function createNewGame(kind, state, priv, codes, opts, rng, seed) {
  const starter = codes[state.starterIndex];
  switch (kind) {
    case 'gomoku':
      state.boardText = '.'.repeat(225); state.lastCell = -1; break;
    case 'snakes':
      state.positions = Object.fromEntries(codes.map(c => [c, 0]));
      state.turnCount = 0; state.commit = null; state.lastRoll = null;
      break;
    case 'checkers': {
      const b = Array(64).fill('.');
      for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
        if ((r + c) % 2 === 0) continue;
        if (r < 3) b[r * 8 + c] = 'b';
        if (r > 4) b[r * 8 + c] = 'r';
      }
      state.boardText = b.join(''); state.mustFrom = -1;
      state.marks = { [starter]:'r',
        [codes.find(c => c !== starter)]:'b' };
      break;
    }
    case 'chess':
      state.boardText = 'rnbqkbnrpppppppp' + '.'.repeat(32)
        + 'PPPPPPPPRNBQKBNR';
      state.whiteCode = starter; state.check = false; break;
    case 'ludo':
      state.tokens = Object.fromEntries(codes.map(c => [c, [-1, -1]]));
      state.turnCount = 0; state.commit = null;
      state.pendingRoll = 0; state.lastRoll = null; break;
    case 'race2048': {
      state.seed = seed;
      state.deadline = (opts.now || Date.now()) + 180000;
      state.grids = {}; state.moveCounts = {};
      for (const c of codes) {
        state.grids[c] = Array(16).fill(0);
        state.moveCounts[c] = 0;
        spawn2048(state, c); spawn2048(state, c);
      }
      break;
    }
    case 'dominoes': {
      let tiles = [];
      for (let a = 0; a <= 6; a++) for (let b = a; b <= 6; b++)
        tiles.push({ id:'d' + a + '-' + b, a, b });
      if (opts.deckOrder) {
        const byFace = Object.fromEntries(tiles.map(t =>
          [t.a + '-' + t.b, t]));
        tiles = opts.deckOrder.map((x, i) =>
          typeof x === 'object' ? x
            : { ...byFace[x], id:'d' + i + '-' + x });
      } else tiles = shuffled(tiles, rng);
      const per = codes.length === 2 ? 7 : 5;
      priv.hands = {}; priv.deck = tiles;
      for (const c of codes) priv.hands[c] = priv.deck.splice(0, per);
      state.chain = []; state.ends = null; state.passes = 0;
      state.counts = Object.fromEntries(
        codes.map(c => [c, priv.hands[c].length]));
      state.boneyardCount = priv.deck.length;
      break;
    }
    case 'sudoku': {
      const perm = shuffled([1,2,3,4,5,6,7,8,9], rng);
      const map = d => d === '0' ? '0' : String(perm[Number(d) - 1]);
      state.puzzle = [...SUDOKU_PUZZLE].map(map).join('');
      priv.solution = [...SUDOKU_SOLUTION].map(map).join('');
      state.solvedCells = Object.fromEntries(codes.map(c => [c, []]));
      state.totalBlanks = [...state.puzzle].filter(d => d === '0').length;
      priv.hands = Object.fromEntries(codes.map(c => [c, []]));
      break;
    }
    case 'crossword': {
      const t = CROSS_TEMPLATES[
        Math.floor(rng() * CROSS_TEMPLATES.length)];
      priv.solution = t.rows.join('');
      state.size = 5;
      state.grid = [...priv.solution]
        .map(ch => ch === '#' ? '#' : '.').join('');
      state.clues = t.clues;
      state.solvedBy = {};
      state.totalLetters = [...priv.solution]
        .filter(ch => ch !== '#').length;
      break;
    }
    case 'battleship':
      state.phase = 'place'; state.commits = {};
      state.shots = Object.fromEntries(codes.map(c => [c, []]));
      state.hits = Object.fromEntries(codes.map(c => [c, []]));
      state.pendingShot = null; state.reveals = {};
      state.shipCells = 8; break;
    case 'drawguess': {
      let word = normalizeArabicWord(opts.word || '');
      if (!word) word = DRAW_WORDS[
        Math.floor(rng() * DRAW_WORDS.length)];
      priv.word = word;
      state.drawerCode = codes[0];
      state.wordLength = [...word].length;
      state.wordHash = sha256HexSync(word);
      state.strokes = []; state.guesses = [];
      state.deadline = (opts.now || Date.now()) + 120000;
      state.revealedWord = '';
      break;
    }
    case 'outsider': {
      const cats = Object.keys(OUTSIDER_BANK);
      const category = OUTSIDER_BANK[opts.category]
        ? opts.category
        : cats[Math.floor(rng() * cats.length)];
      const words = OUTSIDER_BANK[category].words;
      const word = opts.word && words.includes(opts.word)
        ? opts.word
        : words[Math.floor(rng() * words.length)];
      const outsiderIndex = Number.isInteger(opts.outsiderIndex)
        ? ((opts.outsiderIndex % codes.length) + codes.length)
            % codes.length
        : Math.floor(rng() * codes.length);
      const outsider = codes[outsiderIndex];
      priv.word = word;
      priv.outsiderCode = outsider;
      priv.votes = {};
      priv.hands = {};
      for (const c of codes) {
        priv.hands[c] = [{ id:'w', word: c === outsider ? '' : word,
          category, outsider: c === outsider }];
      }
      state.category = category;
      state.categoryLabel = OUTSIDER_BANK[category].label;
      state.bankVersion = OUTSIDER_BANK_VERSION;
      state.phase = 'question';
      state.questions = [];
      state.voted = [];
      state.outsiderCode = null;
      state.options = [];
      state.revealedWord = '';
      priv.seed = seed;
      break;
    }
    case 'huroof': {
      // 25 حرفًا عربيًا عشوائيًا بلا تكرار (opts.board للاختبار)
      const given = Array.isArray(opts.board) ? opts.board
        : [...String(opts.board || '')];
      state.board = given.length === 25
          && new Set(given).size === 25
          && given.every(ch => HUROOF_LETTERS.includes(ch))
        ? given
        : shuffled(HUROOF_LETTERS, rng).slice(0, 25);
      state.owner = Array(25).fill(0);
      state.teams = huroofTeams(codes.map(code => ({ code })));
      state.turnTeam = 1; // الأخضر يبدأ دائمًا
      state.phase = 'pick';
      state.question = null;
      state.winnerTeam = 0;
      state.usedQuestionIds = [];
      state.lastResult = null;
      state.seed = seed;
      state.bankVersion = (opts.bank && opts.bank.bankVersion)
        || QUIZ_BANK_VERSION;
      state.starterIndex = 0;
      state.turnIndex = 0;
      priv.seed = seed;
      break;
    }
    case 'mathrace': case 'numguess': case 'highcard':
      // حتمية من seed، يتحقق كل طرف (لا يد خاصة)
      state.seed = seed;
      state.qIndex = 0;
      state.roundNo = 1;
      state.guesses = [];
      state.draws = {};
      state.lastResult = '';
      break;
    case 'baloot': {
      if (codes.length !== 4) return false;
      state.seed = seed;
      state.match0 = 0;
      state.match1 = 0;
      state.lastHandScore = '';
      balootDeal(state, priv, codes, seed, 1, state.starterIndex % 4);
      break;
    }
    case 'carrom': {
      if (codes.length !== 2) return false;
      state.discs = carromInitialDiscs();
      state.queenPending = -1;
      state.shotCount = 0;
      state.lastShot = null;
      state.message = '🎯 اضرب الأقراص نحو الجيوب في الزوايا';
      break;
    }
    default: return false;
  }
  return true;
}
function spawn2048(state, code) {
  const grid = state.grids[code];
  const empty = grid.map((v, i) => v ? -1 : i).filter(i => i >= 0);
  if (!empty.length) return;
  const rng = seededRng(state.seed + ':2048:' + code + ':'
    + state.moveCounts[code] + ':' + grid.join(','));
  grid[empty[Math.floor(rng() * empty.length)]] =
    rng() < 0.9 ? 2 : 4;
}
export function checkersMoves(boardText, mark, mustFrom = -1) {
  const b = [...boardText], moves = [], caps = [];
  const own = ch => mark === 'r' ? 'rR'.includes(ch) : 'bB'.includes(ch);
  const foe = ch => mark === 'r' ? 'bB'.includes(ch) : 'rR'.includes(ch);
  for (let i = 0; i < 64; i++) {
    if (!own(b[i])) continue;
    if (mustFrom >= 0 && i !== mustFrom) continue;
    const r = Math.floor(i / 8), c = i % 8;
    const dirs = b[i] === 'R' || b[i] === 'B'
      ? [[-1,-1],[-1,1],[1,-1],[1,1]]
      : mark === 'r' ? [[-1,-1],[-1,1]] : [[1,-1],[1,1]];
    for (const [dr, dc] of dirs) {
      const r1 = r + dr, c1 = c + dc;
      if (r1 < 0 || r1 > 7 || c1 < 0 || c1 > 7) continue;
      const j = r1 * 8 + c1;
      if (b[j] === '.') moves.push({ from:i, to:j, capture:-1 });
      const r2 = r + 2 * dr, c2 = c + 2 * dc;
      if (r2 < 0 || r2 > 7 || c2 < 0 || c2 > 7) continue;
      const k = r2 * 8 + c2;
      // الأسر مسموح للخلف أيضًا للقطعة العادية (قاعدة شائعة)
      if (foe(b[j]) && b[k] === '.')
        caps.push({ from:i, to:k, capture:j });
    }
    if (b[i] === 'r' || b[i] === 'b') {
      const back = mark === 'r' ? 1 : -1;
      for (const dc of [-1, 1]) {
        const r1 = r + back, c1 = c + dc;
        const r2 = r + 2 * back, c2 = c + 2 * dc;
        if (r2 < 0 || r2 > 7 || c2 < 0 || c2 > 7) continue;
        const j = r1 * 8 + c1, k = r2 * 8 + c2;
        if (foe(b[j]) && b[k] === '.'
            && !caps.some(m => m.from === i && m.to === k))
          caps.push({ from:i, to:k, capture:j });
      }
    }
  }
  return caps.length ? caps : (mustFrom >= 0 ? [] : moves);
}
export function chessLegalMoves(boardText, white) {
  const b = [...boardText];
  const own = ch => white ? /[PNBRQK]/.test(ch) : /[pnbrqk]/.test(ch);
  const foe = ch => white ? /[pnbrqk]/.test(ch) : /[PNBRQK]/.test(ch);
  const pseudo = [];
  const inside = (r, c) => r >= 0 && r < 8 && c >= 0 && c < 8;
  for (let i = 0; i < 64; i++) {
    if (!own(b[i])) continue;
    const r = Math.floor(i / 8), c = i % 8, t = b[i].toLowerCase();
    const add = (r2, c2) => {
      if (!inside(r2, c2)) return false;
      const j = r2 * 8 + c2;
      if (own(b[j])) return false;
      pseudo.push({ from:i, to:j });
      return b[j] === '.';
    };
    if (t === 'p') {
      const dir = white ? -1 : 1, start = white ? 6 : 1;
      if (inside(r + dir, c) && b[(r + dir) * 8 + c] === '.') {
        pseudo.push({ from:i, to:(r + dir) * 8 + c });
        if (r === start && b[(r + 2 * dir) * 8 + c] === '.')
          pseudo.push({ from:i, to:(r + 2 * dir) * 8 + c });
      }
      for (const dc of [-1, 1]) {
        const r2 = r + dir, c2 = c + dc;
        if (inside(r2, c2) && foe(b[r2 * 8 + c2]))
          pseudo.push({ from:i, to:r2 * 8 + c2 });
      }
    } else if (t === 'n') {
      for (const [dr, dc] of [[-2,-1],[-2,1],[-1,-2],[-1,2],
          [1,-2],[1,2],[2,-1],[2,1]]) add(r + dr, c + dc);
    } else if (t === 'k') {
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++)
        if (dr || dc) add(r + dr, c + dc);
    } else {
      const dirs = t === 'r' ? [[-1,0],[1,0],[0,-1],[0,1]]
        : t === 'b' ? [[-1,-1],[-1,1],[1,-1],[1,1]]
        : [[-1,0],[1,0],[0,-1],[0,1],[-1,-1],[-1,1],[1,-1],[1,1]];
      for (const [dr, dc] of dirs) {
        let r2 = r + dr, c2 = c + dc;
        while (add(r2, c2)) { r2 += dr; c2 += dc; }
      }
    }
  }
  return pseudo.filter(m => {
    const nb = [...b];
    let piece = nb[m.from];
    nb[m.from] = '.';
    if (piece === 'P' && m.to < 8) piece = 'Q';
    if (piece === 'p' && m.to >= 56) piece = 'q';
    nb[m.to] = piece;
    return !chessInCheck(nb.join(''), white);
  });
}
export function chessInCheck(boardText, white) {
  const b = [...boardText];
  const king = b.indexOf(white ? 'K' : 'k');
  if (king < 0) return true;
  const kr = Math.floor(king / 8), kc = king % 8;
  const foe = ch => white ? /[pnbrqk]/.test(ch) : /[PNBRQK]/.test(ch);
  // بيادق وفرسان وملك
  const pdir = white ? -1 : 1;
  for (const dc of [-1, 1]) {
    const r = kr + pdir, c = kc + dc;
    if (r >= 0 && r < 8 && c >= 0 && c < 8
        && b[r * 8 + c] === (white ? 'p' : 'P')) return true;
  }
  for (const [dr, dc] of [[-2,-1],[-2,1],[-1,-2],[-1,2],
      [1,-2],[1,2],[2,-1],[2,1]]) {
    const r = kr + dr, c = kc + dc;
    if (r >= 0 && r < 8 && c >= 0 && c < 8
        && b[r * 8 + c] === (white ? 'n' : 'N')) return true;
  }
  for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
    const r = kr + dr, c = kc + dc;
    if ((dr || dc) && r >= 0 && r < 8 && c >= 0 && c < 8
        && b[r * 8 + c] === (white ? 'k' : 'K')) return true;
  }
  const ray = (dirs, types) => {
    for (const [dr, dc] of dirs) {
      let r = kr + dr, c = kc + dc;
      while (r >= 0 && r < 8 && c >= 0 && c < 8) {
        const ch = b[r * 8 + c];
        if (ch !== '.') {
          if (foe(ch) && types.includes(ch.toLowerCase())) return true;
          break;
        }
        r += dr; c += dc;
      }
    }
    return false;
  };
  return ray([[-1,0],[1,0],[0,-1],[0,1]], 'rq')
    || ray([[-1,-1],[-1,1],[1,-1],[1,1]], 'bq');
}
function validPlacement(p) {
  if (!p || p.length !== 64 || /[^S.]/.test(p)) return false;
  const seen = new Set(), sizes = [];
  for (let i = 0; i < 64; i++) {
    if (p[i] !== 'S' || seen.has(i)) continue;
    const stack = [i]; seen.add(i); let size = 0;
    while (stack.length) {
      const j = stack.pop(); size++;
      const r = Math.floor(j / 8), c = j % 8;
      for (const [dr, dc] of [[-1,0],[1,0],[0,-1],[0,1]]) {
        const r2 = r + dr, c2 = c + dc, k = r2 * 8 + c2;
        if (r2 >= 0 && r2 < 8 && c2 >= 0 && c2 < 8
            && p[k] === 'S' && !seen.has(k)) {
          seen.add(k); stack.push(k);
        }
      }
    }
    sizes.push(size);
  }
  return sizes.sort().join() === '2,3,3';
}

function applyNewGame(kind, ctx) {
  const { state, priv, codes, actor, move, now, action, done, setTurn,
    players } = ctx;
  const host = codes[0];
  const next = c => nextCode(players, c);
  // رمية ملتزم بها مشتركة (ثعبان/لودو)
  const diceStep = () => {
    if (state.turnCode !== actor) return null;
    if (action === 'commit') {
      if (state.commit || !move.hash) return null;
      state.commit = { code:actor, hash:move.hash,
        turnCount:state.turnCount };
      return done();
    }
    if (action === 'reveal') {
      if (!state.commit || state.commit.code !== actor
          || state.commit.hash !== diceCommitHashSync(move.nonce || ''))
        return null;
      const value = diceValue(state.gameId, state.turnCount, actor,
        move.nonce);
      state.commit = null; state.turnCount++;
      state.lastRoll = { code:actor, value };
      return value;
    }
    return null;
  };

  if (kind === 'gomoku') {
    if (state.turnCode !== actor) return null;
    const cell = move.cell, b = [...state.boardText];
    if (!Number.isInteger(cell) || cell < 0 || cell >= 225
        || b[cell] !== '.') return null;
    const mark = actor === codes[state.starterIndex] ? 'X' : 'O';
    b[cell] = mark; state.boardText = b.join('');
    state.lastCell = cell;
    const r = Math.floor(cell / 15), c = cell % 15;
    let won = false;
    for (const [dr, dc] of [[0,1],[1,0],[1,1],[1,-1]]) {
      let n = 1;
      for (const s of [1, -1]) {
        let r2 = r + dr * s, c2 = c + dc * s;
        while (r2 >= 0 && r2 < 15 && c2 >= 0 && c2 < 15
            && b[r2 * 15 + c2] === mark) {
          n++; r2 += dr * s; c2 += dc * s;
        }
      }
      if (n >= 5) won = true;
    }
    if (won) return done(finish(state, actor, 'خمسة في صف 🎉'));
    if (!state.boardText.includes('.'))
      return done(finish(state, 'draw', 'تعادل 🤝'));
    setTurn(next(actor)); return done();
  }
  if (kind === 'snakes') {
    const v = diceStep();
    if (v == null || typeof v !== 'number') return v;
    let pos = (state.positions[actor] || 0) + v;
    if (pos > 100) pos = 200 - pos;
    if (SNAKES_LADDERS[pos]) pos = SNAKES_LADDERS[pos];
    if (SNAKES_SNAKES[pos]) pos = SNAKES_SNAKES[pos];
    state.positions[actor] = pos;
    state.scores[actor] = pos;
    if (pos === 100) return done(finish(state, actor, 'وصل 100 🐍'));
    if (v !== 6) setTurn(next(actor));
    return done();
  }
  if (kind === 'checkers') {
    if (state.turnCode !== actor) return null;
    const mark = state.marks[actor];
    const legal = checkersMoves(state.boardText, mark, state.mustFrom);
    const m = legal.find(x => x.from === move.from && x.to === move.to);
    if (!m) return null;
    const b = [...state.boardText];
    let piece = b[m.from]; b[m.from] = '.';
    if (m.capture >= 0) b[m.capture] = '.';
    const row = Math.floor(m.to / 8);
    let promoted = false;
    if (piece === 'r' && row === 0) { piece = 'R'; promoted = true; }
    if (piece === 'b' && row === 7) { piece = 'B'; promoted = true; }
    b[m.to] = piece; state.boardText = b.join('');
    const foeCode = codes.find(c => c !== actor);
    const foeMark = state.marks[foeCode];
    if (!b.some(ch => foeMark === 'r' ? 'rR'.includes(ch)
        : 'bB'.includes(ch)))
      return done(finish(state, actor, 'أسرت كل القطع 👑'));
    if (m.capture >= 0 && !promoted) {
      const more = checkersMoves(state.boardText, mark, m.to)
        .filter(x => x.capture >= 0);
      if (more.length) { state.mustFrom = m.to; return done(); }
    }
    state.mustFrom = -1;
    if (!checkersMoves(state.boardText, foeMark).length)
      return done(finish(state, actor, 'لا حركات للخصم 👑'));
    setTurn(foeCode); return done();
  }
  if (kind === 'chess') {
    if (state.turnCode !== actor) return null;
    const white = actor === state.whiteCode;
    const legal = chessLegalMoves(state.boardText, white);
    const m = legal.find(x => x.from === move.from && x.to === move.to);
    if (!m) return null;
    const b = [...state.boardText];
    let piece = b[m.from]; b[m.from] = '.';
    if (piece === 'P' && m.to < 8) piece = 'Q';
    if (piece === 'p' && m.to >= 56) piece = 'q';
    b[m.to] = piece; state.boardText = b.join('');
    state.lastFrom = m.from; state.lastTo = m.to;
    const foeCode = codes.find(c => c !== actor);
    const foeMoves = chessLegalMoves(state.boardText, !white);
    state.check = chessInCheck(state.boardText, !white);
    if (!foeMoves.length) {
      if (state.check)
        return done(finish(state, actor, 'كش مات ♟️'));
      return done(finish(state, 'draw', 'جمود — تعادل 🤝'));
    }
    setTurn(foeCode); return done();
  }
  if (kind === 'ludo') {
    if (state.pendingRoll) {
      if (state.turnCode !== actor) return null;
      const roll = state.pendingRoll;
      const idx = codes.indexOf(actor);
      const offset = idx * 10;
      const tokens = state.tokens[actor];
      const canMove = tokens.map(t =>
        t === -1 ? roll === 6 : t < 40 && t + roll <= 40);
      if (move.pass) {
        if (canMove.some(Boolean)) return null;
        state.pendingRoll = 0;
        if (roll !== 6) setTurn(next(actor));
        return done();
      }
      const ti = move.token;
      if (!Number.isInteger(ti) || ti < 0 || ti > 1
          || !canMove[ti]) return null;
      let captured = false;
      tokens[ti] = tokens[ti] === -1 ? 0 : tokens[ti] + roll;
      if (tokens[ti] < 40) {
        const abs = (tokens[ti] + offset) % 40;
        for (const c of codes) {
          if (c === actor) continue;
          const oOff = codes.indexOf(c) * 10;
          state.tokens[c] = state.tokens[c].map(t =>
            t >= 0 && t < 40 && (t + oOff) % 40 === abs
              ? (captured = true, -1) : t);
        }
      }
      state.pendingRoll = 0;
      state.scores[actor] = tokens.reduce((s, t) =>
        s + Math.max(0, t), 0);
      if (tokens.every(t => t === 40))
        return done(finish(state, actor, 'أوصل القطعتين 🏠'));
      if (roll !== 6 && !captured && tokens[ti] !== 40)
        setTurn(next(actor));
      return done();
    }
    const v = diceStep();
    if (v == null || typeof v !== 'number') return v;
    state.pendingRoll = v;
    return done();
  }
  if (kind === 'race2048') {
    if (move.finish) {
      if (now < state.deadline
          && !codes.every(c => !grid2048Moves(state.grids[c])))
        return null;
      const best = Math.max(...codes.map(c => state.scores[c] || 0));
      const winners = codes.filter(c =>
        (state.scores[c] || 0) === best);
      return done(finish(state,
        winners.length === 1 ? winners[0] : 'draw',
        'انتهى سباق 2048 🔢'));
    }
    if (now >= state.deadline) return null;
    const dir = move.dir;
    if (!['L','R','U','D'].includes(dir)) return null;
    const res = slide2048(state.grids[actor], dir);
    if (!res.changed) return null;
    state.grids[actor] = res.grid;
    state.scores[actor] = (state.scores[actor] || 0) + res.gained;
    state.moveCounts[actor]++;
    spawn2048(state, actor);
    return done();
  }
  if (kind === 'dominoes') {
    if (state.turnCode !== actor || !priv.hands) return null;
    const hand = priv.hands[actor] || [];
    const sync = () => {
      state.counts = Object.fromEntries(
        codes.map(c => [c, (priv.hands[c] || []).length]));
      state.boneyardCount = (priv.deck || []).length;
    };
    const endGame = () => {
      const pips = Object.fromEntries(codes.map(c => [c,
        (priv.hands[c] || []).reduce((s, t) => s + t.a + t.b, 0)]));
      const best = Math.min(...codes.map(c => pips[c]));
      const winners = codes.filter(c => pips[c] === best);
      if (winners.length === 1)
        state.scores[winners[0]] = codes
          .filter(c => c !== winners[0])
          .reduce((s, c) => s + pips[c], 0);
      state.finalPips = pips;
      return done(finish(state,
        winners.length === 1 ? winners[0] : 'draw',
        'انتهت الدومينو 🁢'));
    };
    if (move.draw) {
      if (!priv.deck || !priv.deck.length) return null;
      hand.push(priv.deck.shift()); sync(); return done();
    }
    if (move.pass) {
      if (priv.deck && priv.deck.length) return null;
      const playable = hand.some(t => !state.ends
        || t.a === state.ends[0] || t.b === state.ends[0]
        || t.a === state.ends[1] || t.b === state.ends[1]);
      if (playable) return null;
      state.passes++;
      if (state.passes >= codes.length) { sync(); return endGame(); }
      setTurn(next(actor)); sync(); return done();
    }
    const face = String(move.play || '');
    const idx = hand.findIndex(t =>
      (t.a + '-' + t.b) === face || (t.b + '-' + t.a) === face
      || t.id === move.playId);
    if (idx < 0) return null;
    const tile = hand[idx];
    const side = move.side === 'L' ? 'L' : 'R';
    if (!state.ends) {
      hand.splice(idx, 1);
      state.chain = [tile.a + '-' + tile.b];
      state.ends = [tile.a, tile.b];
    } else {
      const end = side === 'L' ? state.ends[0] : state.ends[1];
      if (tile.a !== end && tile.b !== end) return null;
      hand.splice(idx, 1);
      const other = tile.a === end ? tile.b : tile.a;
      const oriented = side === 'L'
        ? other + '-' + end : end + '-' + other;
      if (side === 'L') {
        state.chain.unshift(oriented); state.ends[0] = other;
      } else {
        state.chain.push(oriented); state.ends[1] = other;
      }
    }
    state.passes = 0; sync();
    if (!hand.length) return endGame();
    setTurn(next(actor)); return done();
  }
  if (kind === 'sudoku') {
    if (!priv.solution) return null;
    const cell = move.cell, digit = move.digit;
    if (!Number.isInteger(cell) || cell < 0 || cell > 80
        || state.puzzle[cell] !== '0'
        || state.solvedCells[actor].includes(cell)) return null;
    if (String(digit) !== priv.solution[cell]) {
      state.scores[actor] = (state.scores[actor] || 0) - 5;
      state.message = 'رقم خاطئ (-5)';
      return done();
    }
    state.solvedCells[actor].push(cell);
    state.scores[actor] = (state.scores[actor] || 0) + 10;
    priv.hands = priv.hands || {};
    priv.hands[actor] = state.solvedCells[actor]
      .map(c => ({ id:'c' + c, cell:c,
        digit:Number(priv.solution[c]) }));
    if (state.solvedCells[actor].length >= state.totalBlanks)
      return done(finish(state, actor, 'أكمل السودوكو 🔢'));
    return done();
  }
  if (kind === 'crossword') {
    if (!priv.solution) return null;
    const cell = move.cell;
    const letter = normalizeArabicWord(move.letter || '');
    if (!Number.isInteger(cell) || cell < 0 || cell >= 25
        || state.grid[cell] !== '.' || [...letter].length !== 1)
      return null;
    if (letter !== priv.solution[cell]) {
      state.scores[actor] = (state.scores[actor] || 0) - 2;
      state.message = 'حرف خاطئ (-2)';
      return done();
    }
    const g = [...state.grid]; g[cell] = letter;
    state.grid = g.join('');
    state.solvedBy[cell] = actor;
    state.scores[actor] = (state.scores[actor] || 0) + 10;
    if (!state.grid.includes('.')) {
      const best = Math.max(...codes.map(c => state.scores[c] || 0));
      const winners = codes.filter(c =>
        (state.scores[c] || 0) === best);
      return done(finish(state,
        winners.length === 1 ? winners[0] : 'draw',
        'اكتملت الكلمات المتقاطعة ✏️'));
    }
    return done();
  }
  if (kind === 'battleship') {
    const foe = codes.find(c => c !== actor);
    if (state.phase === 'place') {
      if (action !== 'commit' || !move.hash
          || state.commits[actor]) return null;
      state.commits[actor] = move.hash;
      if (codes.every(c => state.commits[c])) {
        state.phase = 'battle';
        setTurn(codes[state.starterIndex]);
      }
      return done();
    }
    if (state.phase === 'battle') {
      if (move.answer) {
        if (!state.pendingShot || state.pendingShot.by === actor)
          return null;
        const cell = state.pendingShot.cell;
        const shooter = state.pendingShot.by;
        state.pendingShot = null;
        if (move.hit) {
          state.hits[shooter].push(cell);
          if (state.hits[shooter].length >= state.shipCells) {
            state.phase = 'reveal';
            state.shooterCode = shooter;
            return done();
          }
          setTurn(shooter);
        } else setTurn(actor);
        return done();
      }
      if (state.turnCode !== actor || state.pendingShot) return null;
      const cell = move.cell;
      if (!Number.isInteger(cell) || cell < 0 || cell > 63
          || state.shots[actor].includes(cell)) return null;
      state.shots[actor].push(cell);
      state.pendingShot = { by:actor, cell };
      return done();
    }
    if (state.phase === 'reveal') {
      const placement = String(move.placement || '');
      if (!placement || state.reveals[actor]) return null;
      if (sha256HexSync(placement + ':' + (move.salt || ''))
          !== state.commits[actor]) {
        return done(finish(state, foe,
          'تموضع لا يطابق الالتزام — خسارة 🚢'));
      }
      state.reveals[actor] = placement;
      if (!codes.every(c => state.reveals[c])) return done();
      const shooter = state.shooterCode;
      const defender = codes.find(c => c !== shooter);
      const defPlace = state.reveals[defender];
      const honest = state.shots[shooter].every(cell =>
        state.hits[shooter].includes(cell)
          === (defPlace[cell] === 'S'));
      if (!validPlacement(state.reveals[shooter]))
        return done(finish(state, defender, 'تموضع غير صالح 🚢'));
      if (!validPlacement(defPlace) || !honest)
        return done(finish(state, shooter,
          'أغرق كل السفن (أو كذب المدافع) 🚢'));
      return done(finish(state, shooter, 'أغرق كل السفن 🚢'));
    }
    return null;
  }
  if (kind === 'drawguess') {
    if (move.stroke || move.clear) {
      if (actor !== state.drawerCode) return null;
      if (move.clear) { state.strokes = []; return done(); }
      const pts = move.stroke.points || [];
      if (!Array.isArray(pts) || pts.length < 2 || pts.length > 400
          || pts.length % 2
          || pts.some(n => !Number.isInteger(n) || n < 0 || n > 1000)
          || state.strokes.length >= 200) return null;
      state.strokes.push({ points:pts,
        color:String(move.stroke.color || '#000').slice(0, 16),
        width:Math.min(30, Math.max(1, move.stroke.width || 4)) });
      return done();
    }
    if (move.timeout) {
      if (actor !== host || now < state.deadline) return null;
      state.revealedWord = priv.word || '';
      return done(finish(state, 'draw', 'انتهى الوقت 🎨'));
    }
    const guess = normalizeArabicWord(move.guess || '');
    if (actor === state.drawerCode || !guess || !priv.word)
      return null;
    const correct = guess === priv.word;
    state.guesses.push({ code:actor, text:guess, correct });
    if (state.guesses.length > 50) state.guesses.shift();
    if (correct) {
      state.scores[actor] = (state.scores[actor] || 0) + 100;
      state.scores[state.drawerCode] =
        (state.scores[state.drawerCode] || 0) + 50;
      state.revealedWord = priv.word;
      return done(finish(state, actor, 'خمّن الكلمة 🎨'));
    }
    return done();
  }
  if (kind === 'outsider') {
    if (!priv.word || !priv.outsiderCode) return null;
    if (state.phase === 'question') {
      if (move.skipQuestions) {
        if (actor !== host) return null;
        state.phase = 'vote';
        return done();
      }
      if (state.turnCode !== actor) return null;
      const target = move.ask;
      if (!codes.includes(target) || target === actor) return null;
      state.questions.push({ from:actor, to:target,
        text:String(move.text || '').slice(0, 120) });
      if (state.questions.length >= codes.length) {
        state.phase = 'vote';
      } else setTurn(next(actor));
      return done();
    }
    if (state.phase === 'vote') {
      const target = move.vote;
      if (!codes.includes(target) || target === actor
          || state.voted.includes(actor)) return null;
      priv.votes = priv.votes || {};
      priv.votes[actor] = target;
      state.voted.push(actor);
      if (state.voted.length < codes.length) return done();
      const tally = {};
      for (const c of codes) tally[c] = 0;
      for (const v of Object.values(priv.votes)) tally[v]++;
      state.tally = tally;
      state.outsiderCode = priv.outsiderCode;
      const max = Math.max(...codes.map(c => tally[c]));
      const caught = tally[priv.outsiderCode] === max
        && codes.filter(c => tally[c] === max).length === 1;
      state.caught = caught;
      if (!caught) {
        state.scores[priv.outsiderCode] =
          (state.scores[priv.outsiderCode] || 0) + 100;
        state.revealedWord = priv.word;
        return done(finish(state, priv.outsiderCode,
          'لم يُكشف اللي برا السالفة 🕵️'));
      }
      const words = OUTSIDER_BANK[state.category].words
        .filter(w => w !== priv.word);
      const optsRng = seededRng((priv.seed || '') + ':outsider-options');
      const decoys = shuffled(words, optsRng).slice(0, 3);
      state.options = shuffled([priv.word, ...decoys], optsRng);
      state.phase = 'guess';
      setTurn(priv.outsiderCode);
      return done();
    }
    if (state.phase === 'guess') {
      if (actor !== priv.outsiderCode) return null;
      const guess = normalizeArabicWord(move.guess || '');
      if (!guess) return null;
      state.revealedWord = priv.word;
      if (guess === normalizeArabicWord(priv.word)) {
        state.scores[actor] = (state.scores[actor] || 0) + 100;
        return done(finish(state, actor,
          'كُشف لكنه خمّن الكلمة 🕵️'));
      }
      for (const c of codes) {
        if (c !== actor)
          state.scores[c] = (state.scores[c] || 0) + 50;
      }
      const winners = codes.filter(c => c !== actor);
      return done(finish(state,
        winners.length === 1 ? winners[0] : 'draw',
        'كُشف اللي برا السالفة ولم يخمّن 🎉'));
    }
    return null;
  }
  if (kind === 'huroof') {
    // المضيف حاكم وحكم: كل الحركات تصل إليه ويتحقق منها هنا.
    const myTeam = state.teams[actor];
    const resolve = (correct, choice, extra = {}) => {
      const q = state.question;
      const team = state.turnTeam;
      if (correct) state.owner[q.cell] = team;
      state.lastResult = { cell:q.cell, letter:q.letter,
        text:q.text, choices:q.choices,
        correctIndex:q.correctIndex, choice,
        correct, team, by:actor, ...extra };
      state.question = null;
      const winnerTeam = correct ? huroofWinnerTeam(state.owner) : 0;
      if (winnerTeam) {
        state.winnerTeam = winnerTeam;
        state.phase = 'over';
        const captain = codes.find(c => state.teams[c] === winnerTeam);
        return done(finish(state, captain,
          'فاز الفريق ' + HUROOF_TEAM_LABELS[winnerTeam] + ' ⬢'));
      }
      if (!state.owner.includes(0)) {
        state.phase = 'over';
        return done(finish(state, 'draw', 'امتلأت اللوحة — تعادل 🤝'));
      }
      state.phase = 'pick';
      // الصحيحة تُبقي الدور للفريق نفسه، والخاطئة تنقله
      if (!correct) state.turnTeam = team === 1 ? 2 : 1;
      state.message = correct
        ? 'إجابة صحيحة — الخلية للفريق '
          + HUROOF_TEAM_LABELS[team] + ' ويبقى دوره'
        : extra.timeout ? 'انتهى الوقت — انتقل الدور'
        : 'إجابة خاطئة — انتقل الدور';
      return done();
    };
    if (move.action === 'pick') {
      if (state.phase !== 'pick' || myTeam !== state.turnTeam)
        return null;
      const cell = move.cell;
      if (!Number.isInteger(cell) || cell < 0 || cell > 24
          || state.owner[cell] !== 0) return null;
      const bank = priv.bank || priv.quizBank;
      const picked = huroofPickQuestion(bank, state.board[cell],
        (state.seed || priv.seed || '') + ':huroof:' + state.seq
          + ':' + cell,
        state.usedQuestionIds);
      if (!picked) return null; // بنك الأسئلة غير محمّل عند المضيف
      if (picked.id) state.usedQuestionIds.push(picked.id);
      state.question = { cell, letter:state.board[cell],
        text:picked.text, choices:picked.choices,
        correctIndex:picked.correctIndex,
        questionId:picked.id,
        deadlineTs: now + HUROOF_SECONDS * 1000 };
      state.phase = 'question';
      state.lastResult = null;
      state.message = 'سؤال حرف «' + state.board[cell]
        + '» للفريق ' + HUROOF_TEAM_LABELS[state.turnTeam];
      return done();
    }
    if (state.phase !== 'question' || !state.question) return null;
    if (move.action === 'answer') {
      if (myTeam !== state.turnTeam) return null;
      if (!Number.isInteger(move.choice)
          || move.choice < 0 || move.choice > 3) return null;
      if (now > state.question.deadlineTs) return null; // فات الوقت
      return resolve(move.choice === state.question.correctIndex,
        move.choice);
    }
    if (move.action === 'judge') {
      // تجاوز الحكم: المضيف وحده، أثناء السؤال، صحيحة أو خاطئة
      if (actor !== host || typeof move.correct !== 'boolean')
        return null;
      return resolve(move.correct, null, { judged:true });
    }
    if (move.action === 'timeout') {
      if (actor !== host || now < state.question.deadlineTs)
        return null;
      return resolve(false, null, { timeout:true });
    }
    return null;
  }
  if (kind === 'mathrace' || kind === 'numguess'
      || kind === 'highcard') {
    if (state.turnCode !== actor) return null;
    const actorIdx = codes.indexOf(actor);
    const bestOfScores = () => {
      const best = Math.max(...codes.map(c => state.scores[c] || 0));
      const winners = codes.filter(c => (state.scores[c] || 0) === best);
      return winners.length === 1 ? winners[0] : 'draw';
    };
    if (kind === 'mathrace') {
      const qi = state.qIndex || 0;
      if (qi >= MATH_QUESTIONS) return null;
      const q = mathQuestion(state.seed, qi);
      if (!q.choices.includes(move.answer)) return null;
      const correct = move.answer === q.answer;
      if (correct) state.scores[actor] = (state.scores[actor] || 0) + 10;
      state.lastResult = (correct ? '✅ ' : '❌ ') + q.a + ' '
        + mathOpSymbol(q.op) + ' ' + q.b + ' = ' + q.answer;
      state.qIndex = qi + 1;
      if (qi + 1 >= MATH_QUESTIONS)
        return done(finish(state, bestOfScores(),
          'انتهى سباق الحساب ➗'));
    } else if (kind === 'numguess') {
      const guess = move.guess;
      if (!Number.isInteger(guess) || guess < 1 || guess > 100)
        return null;
      const secret = numSecret(state.seed);
      const hint = guess === secret ? '='
        : guess < secret ? 'أكبر ⬆️' : 'أصغر ⬇️';
      state.guesses = [...(state.guesses || []),
        { code: actor, value: guess, hint }];
      state.lastResult = guess + ' ← ' + hint;
      if (guess === secret) {
        state.scores[actor] = (state.scores[actor] || 0) + 100;
        state.secret = secret;
        return done(finish(state, actor, 'خمّن الرقم 🎯'));
      }
    } else { // highcard: كلٌّ يسحب، الأكبر يكسب الجولة
      const round = state.roundNo || 1;
      const draws = { ...(state.draws || {}) };
      if (draws[actor] != null) return null;
      draws[actor] = highCardValue(state.seed, round, actorIdx);
      state.draws = draws;
      state.lastResult = '';
      if (Object.keys(draws).length < codes.length) {
        state.turnIndex = (actorIdx + 1) % codes.length;
        return done();
      }
      const best = Math.max(...codes.map(c => draws[c] || 0));
      const winners = codes.filter(c => draws[c] === best);
      const tie = winners.length !== 1;
      if (!tie)
        state.scores[winners[0]] = (state.scores[winners[0]] || 0) + 1;
      state.lastResult = tie ? 'تعادل في الجولة 🤝'
        : 'فاز بالجولة صاحب ' + best;
      state.lastDraws = { ...draws };
      state.draws = {};
      if (round >= HIGHCARD_ROUNDS)
        return done(finish(state, bestOfScores(),
          'انتهت جولات الرقم الأكبر 🂡'));
      state.roundNo = round + 1;
      state.turnIndex = round % codes.length;
      return done();
    }
    state.turnIndex = (actorIdx + 1) % codes.length;
    return done();
  }
  if (kind === 'baloot') {
    if (codes.length !== 4 || !priv.hands) return null;
    if (actor !== state.turnCode) return null;
    const idx = codes.indexOf(actor);
    if (state.phase === 'bid1' || state.phase === 'bid2') {
      const flipSuit = balootSuit(state.flipCard);
      if (move.bid === 'sun') {
        balootStartPlay(state, priv, codes, actor, 'sun', '');
        return done();
      }
      if (move.bid === 'hokm') {
        const s = state.phase === 'bid1' ? flipSuit : move.suit;
        if (!BALOOT_SUITS.includes(s)
            || (state.phase === 'bid2' && s === flipSuit)) return null;
        balootStartPlay(state, priv, codes, actor, 'hokm', s);
        return done();
      }
      if (move.bid !== 'pass') return null;
      const passes = (state.bidPasses || 0) + 1;
      if (passes >= 4) {
        if (state.phase === 'bid1') {
          state.phase = 'bid2';
          state.bidPasses = 0;
          state.turnIndex = ((state.dealer || 0) + 1) % 4;
        } else {
          balootDeal(state, priv, codes, state.seed,
            (state.handNo || 1) + 1, ((state.dealer || 0) + 1) % 4);
        }
        return done();
      }
      state.bidPasses = passes;
      state.turnIndex = (idx + 1) % 4;
      return done();
    }
    if (state.phase !== 'play') return null;
    const card = move.card;
    const hand = balootPrivHand(priv, actor);
    if (!hand.includes(card)) return null;
    const trick = [...(state.trick || [])];
    const trickCodes = [...(state.trickCodes || [])];
    const trump = state.trump || '';
    if (!balootLegal(hand, trick, trump).includes(card)) return null;
    hand.splice(hand.indexOf(card), 1);
    priv.hands[actor] = hand;
    state.counts = { ...(state.counts || {}), [actor]: hand.length };
    trick.push(card);
    trickCodes.push(actor);
    if (trick.length < 4) {
      state.trick = trick;
      state.trickCodes = trickCodes;
      state.turnIndex = (idx + 1) % 4;
      return done();
    }
    const lead = balootSuit(trick[0]);
    let win = 0;
    for (let i = 1; i < 4; i++) {
      const c = trick[i], w = trick[win];
      const cT = !!trump && balootSuit(c) === trump;
      const wT = !!trump && balootSuit(w) === trump;
      if (cT && !wT) win = i;
      else if (cT === wT && (balootSuit(c) === lead || cT)
          && balootStrength(c, trump) > balootStrength(w, trump))
        win = i;
    }
    const winner = trickCodes[win];
    const winTeam = codes.indexOf(winner) % 2;
    let pts = trick.reduce((s, c) => s + balootPoints(c, trump), 0);
    const trickNo = (state.trickNo || 0) + 1;
    if (trickNo === 8) pts += 10; // آخر أكلة
    state['handPoints' + winTeam] =
      (state['handPoints' + winTeam] || 0) + pts;
    state.trickNo = trickNo;
    state.lastTrick = winner;
    state.trick = [];
    state.trickCodes = [];
    if (trickNo < 8) {
      state.turnIndex = codes.indexOf(winner);
      return done();
    }
    const sun = state.contract === 'sun';
    const buyerTeam = codes.indexOf(state.buyer) % 2;
    const hp = [state.handPoints0 || 0, state.handPoints1 || 0];
    const proj = [state.project0 || 0, state.project1 || 0];
    if ((state.balootTeam ?? -1) >= 0) proj[state.balootTeam] += 20;
    const total = sun ? 130 : 162;
    const score = [0, 1].map(t =>
      Math.round((hp[t] + proj[t]) / (sun ? 5 : 10)));
    const buyerWon = hp[buyerTeam] + proj[buyerTeam]
      > (total + proj[0] + proj[1]) / 2;
    if (!buyerWon) { // خسران: الخصم يأخذ كل شيء
      const all = score[0] + score[1];
      score[buyerTeam] = 0;
      score[1 - buyerTeam] = all;
    }
    const match = [(state.match0 || 0) + score[0],
      (state.match1 || 0) + score[1]];
    const lastScore = score[0] + '-' + score[1];
    if ((match[0] >= BALOOT_TARGET || match[1] >= BALOOT_TARGET)
        && match[0] !== match[1]) {
      const wt = match[0] > match[1] ? 0 : 1;
      state.match0 = match[0];
      state.match1 = match[1];
      state.lastHandScore = lastScore;
      state.lastHandBuyerWon = buyerWon;
      return done(finish(state, codes[wt],
        'فاز فريق ' + (wt + 1) + ' بالبلوت ♠️ '
        + match[0] + '-' + match[1]));
    }
    balootDeal(state, priv, codes, state.seed,
      (state.handNo || 1) + 1, ((state.dealer || 0) + 1) % 4);
    state.match0 = match[0];
    state.match1 = match[1];
    state.lastHandScore = lastScore;
    state.lastHandBuyerWon = buyerWon;
    return done();
  }
  if (kind === 'carrom') {
    if (codes.length !== 2) return null;
    const actorIdx = codes.indexOf(actor);
    if (actorIdx !== state.turnIndex) return null;
    const strikerX = move.strikerX != null ? Number(move.strikerX) : 50;
    const angle = move.angle != null ? Number(move.angle)
      : actorIdx === 0 ? -90 : 90;
    const power = move.power != null ? Number(move.power) : 50;
    if (![strikerX, angle, power].every(Number.isFinite)) return null;
    if (strikerX < CARROM.minX - 0.01 || strikerX > CARROM.maxX + 0.01
        || power < 5 || power > 100) return null;
    const sin = Math.sin(angle * Math.PI / 180);
    if (actorIdx === 0 && sin > -0.2) return null;
    if (actorIdx === 1 && sin < 0.2) return null;
    const coins = (state.discs || []).map(d => ({ ...d }));
    const pre = coins.map(d => ({ ...d }));
    const shot = carromSimulate(coins, actorIdx, strikerX, angle, power);
    let gained = 0, queenIn = false;
    for (const t of shot.pocketed) {
      if (t === 2) { queenIn = true; gained += CARROM.queenPoints; }
      else gained += CARROM.coinPoints;
    }
    let msg = '';
    if (state.queenPending === actorIdx) {
      const coinIn = shot.pocketed.some(t => t !== 2);
      if (coinIn && !shot.strikerPocketed) {
        msg += '👑 غطّيت الملكة! ';
      } else {
        state.scores[actor] = Math.max(0,
          (state.scores[actor] || 0) - CARROM.queenPoints);
        const q = { id:0, t:2, x:50, y:50 };
        if (shot.discs.some(d => Math.hypot(d.x - 50, d.y - 50) < 4))
          q.y = 42;
        shot.discs.push(q);
        msg += '👑 لم تُغطَّ الملكة فعادت للوسط. ';
      }
      state.queenPending = -1;
    }
    if (queenIn) {
      if (shot.strikerPocketed) {
        gained -= CARROM.queenPoints;
        shot.discs.push({ id:0, t:2, x:50, y:50 });
        msg += '👑 الملكة عادت بسبب الخطأ. ';
      } else {
        state.queenPending = actorIdx;
        msg += '👑 أسقطت الملكة! غطِّها بقرص في ضربتك التالية. ';
      }
    }
    state.scores[actor] = (state.scores[actor] || 0) + gained;
    if (shot.strikerPocketed) {
      state.scores[actor] = Math.max(0,
        state.scores[actor] - CARROM.foulPenalty);
      msg += '⚠️ خطأ: سقط المضرب في الجيب (−'
        + CARROM.foulPenalty + '). ';
    }
    if (shot.pocketed.length)
      msg += '🎯 أسقطت ' + shot.pocketed.length
        + ' (+' + gained + '). ';
    else if (!shot.strikerPocketed) msg += 'لم يسقط شيء. ';
    state.discs = shot.discs;
    state.shotCount = (state.shotCount || 0) + 1;
    state.lastShot = { pre, actorIdx,
      strikerX: carromRound2(strikerX), angle: carromRound2(angle),
      power: carromRound2(power), seq: (state.seq || 1) + 1 };
    let keepTurn = shot.pocketed.length > 0 && !shot.strikerPocketed;
    if (state.queenPending === actorIdx) keepTurn = true;
    if (!shot.discs.length) {
      state.queenPending = -1;
      const s0 = state.scores[codes[0]] || 0;
      const s1 = state.scores[codes[1]] || 0;
      msg += 'انتهت الأقراص 🏁';
      return done(finish(state,
        s0 === s1 ? 'draw' : codes[s0 > s1 ? 0 : 1], msg));
    }
    if (!keepTurn) state.turnIndex = (actorIdx + 1) % 2;
    else msg += 'دورك من جديد ▶️';
    state.message = msg;
    return done();
  }
  return null;
}
function slide2048(grid, dir) {
  const out = Array(16).fill(0);
  let gained = 0, changed = false;
  for (let line = 0; line < 4; line++) {
    const idx = [];
    for (let i = 0; i < 4; i++) {
      const r = dir === 'U' ? i : dir === 'D' ? 3 - i : line;
      const c = dir === 'L' ? i : dir === 'R' ? 3 - i : line;
      idx.push(r * 4 + c);
    }
    const vals = idx.map(i => grid[i]).filter(v => v);
    const merged = [];
    for (let i = 0; i < vals.length; i++) {
      if (vals[i] === vals[i + 1]) {
        merged.push(vals[i] * 2); gained += vals[i] * 2; i++;
      } else merged.push(vals[i]);
    }
    while (merged.length < 4) merged.push(0);
    idx.forEach((cell, i) => { out[cell] = merged[i]; });
  }
  changed = out.some((v, i) => v !== grid[i]);
  return { grid:out, gained:changed ? gained : 0, changed };
}
function grid2048Moves(grid) {
  return ['L','R','U','D'].some(d => slide2048(grid, d).changed);
}

// ---------- اللعب وحدك ضد الروبوت 🤖 (محلي فقط، بلا بروتوكول) ----------
// الروبوت لاعب محلي يختار حركات قانونية بنفس applyGameMove؛ لا يُرسل
// شيء عبر الشبكة. الصعوبة تتحكم في مهارة الاختيار واحتمال المعرفة.
export const BOT_CODE = 'BOT';
export const BOT2_CODE = 'BOT2';
export const SOLO_DIFFICULTIES = {
  easy:   { label:'سهل 😊', skill:0.30 },
  medium: { label:'متوسط 🙂', skill:0.62 },
  hard:   { label:'صعب 🔥', skill:0.92 },
};
// كل الألعاب الـ26 متاحة وحدك؛ «برا السالفة» بروبوتين، و«بلوت»
// بثلاثة روبوتات (4 لاعبين)، و«تخمين الكلمة» الروبوت صاحب
// الكلمة، و«رسم وتخمين» أنت ترسم وهو يخمّن.
export const SOLO_GAME_KINDS = [...GAME_KIND_LIST];
export const isSoloGameKind = k => SOLO_GAME_KINDS.includes(k);

export function botNextAction(kind, stateIn, players, bot, priv = {},
    difficulty = 'medium', rng = Math.random, mem = {}, now = Date.now()) {
  if (!stateIn || stateIn.status !== 'playing') return null;
  const codes = playerCodes(players);
  if (!codes.includes(bot)) return null;
  const st = canonicalizeState(kind, stateIn, players, stateIn.gameId);
  const skill = (SOLO_DIFFICULTIES[difficulty] || SOLO_DIFFICULTIES.medium).skill;
  const act = (move, action = 'move') => ({ actor: bot, move, action });
  const pick = arr => arr[Math.floor(rng() * arr.length)];
  // أفضل مرشح باحتمال المهارة، وإلا عشوائي (سهل يخطئ أكثر)
  const bestOf = scored => {
    if (!scored.length) return null;
    if (rng() > skill) return pick(scored).v;
    const top = Math.max(...scored.map(s => s.s));
    return pick(scored.filter(s => s.s >= top - 1e-9)).v;
  };
  const knows = () => rng() < skill;
  const myTurn = st.turnCode === bot;
  const hand = (priv.hands && priv.hands[bot]) || [];
  const salt = () => Math.floor(rng() * 1e12).toString(36)
    + Math.floor(rng() * 1e12).toString(36);

  switch (kind) {
    case 'tictactoe': {
      if (!myTurn) return null;
      const me = st.marks[bot], foe = me === 'X' ? 'O' : 'X';
      const score = (board, turn) => {
        const w = tictactoeWinner(board);
        if (w) return w.mark === me ? 10 : w.mark === 'draw' ? 0 : -10;
        const vals = board.map((v, i) => v ? null : i).filter(v => v != null)
          .map(i => { const b = [...board];
            b[i] = turn; return score(b, turn === me ? foe : me); });
        return turn === me ? Math.max(...vals) : Math.min(...vals);
      };
      const empty = st.board.map((v, i) => v ? null : i).filter(v => v != null);
      const cell = bestOf(empty.map(i => {
        const b = [...st.board]; b[i] = me;
        return { v:i, s:score(b, foe) + (i === 4 ? 0.5 : 0) };
      }));
      return cell == null ? null : act({ cell });
    }
    case 'connect4': {
      if (!myTurn) return null;
      const me = st.marks[bot], foe = me === 'R' ? 'Y' : 'R';
      const cols = [0,1,2,3,4,5,6].filter(c => connect4DropRow(st.board, c) >= 0);
      const winsWith = mark => cols.filter(c => {
        const b = [...st.board];
        b[connect4DropRow(b, c) * C4_COLS + c] = mark;
        const w = connect4Winner(b);
        return w && w.mark === mark;
      });
      const myWin = winsWith(me), foeWin = winsWith(foe);
      const col = bestOf(cols.map(c => ({ v:c,
        s:(myWin.includes(c) ? 100 : 0) + (foeWin.includes(c) ? 60 : 0)
          + (3 - Math.abs(3 - c)) * 2 })));
      return col == null ? null : act({ col });
    }
    case 'memory': {
      // ذاكرة الروبوت: يتذكر البطاقات المكشوفة باحتمال المهارة
      mem.seen = mem.seen || {};
      const layout = memoryLayout(st.seed);
      for (const i of st.flipped || [])
        if (rng() < 0.35 + skill * 0.65) mem.seen[i] = layout[i];
      for (const i of st.matched || []) delete mem.seen[i];
      if (!myTurn || (st.flipped || []).length >= 2) return null;
      const open = layout.map((_, i) => i)
        .filter(i => !st.matched.includes(i) && !st.flipped.includes(i));
      if (!open.length) return null;
      if (st.flipped.length === 1) {
        const mate = open.find(i => mem.seen[i] === layout[st.flipped[0]]);
        if (mate != null && knows()) return act({ index: mate });
        return act({ index: pick(open) });
      }
      const known = open.filter(i => mem.seen[i] != null);
      for (const i of known) {
        const mate = known.find(j => j !== i && mem.seen[j] === mem.seen[i]);
        if (mate != null && knows()) return act({ index: i });
      }
      return act({ index: pick(open) });
    }
    case 'rps': {
      mem.rps = mem.rps || {};
      if (!st.commits[bot]) {
        let choice = pick(RPS_CHOICES);
        const last = st.lastRound && st.lastRound.choices;
        const foeCode = codes.find(c => c !== bot);
        if (last && last[foeCode] && knows())
          choice = { rock:'paper', paper:'scissors', scissors:'rock' }[last[foeCode]];
        mem.rps = { round: st.rpsRound, choice, salt: salt() };
        return act({ hash: rpsCommitHashSync(choice, mem.rps.salt),
          round: st.rpsRound }, 'commit');
      }
      if (st.reveals[bot] == null && mem.rps.choice
          && codes.every(c => st.commits[c]))
        return act({ choice: mem.rps.choice, salt: mem.rps.salt,
          round: st.rpsRound }, 'reveal');
      return null;
    }
    case 'quiz': {
      if (st.phase !== 'question') return null;
      mem.quiz = mem.quiz || {};
      if (!st.commits[bot]) {
        const q = (priv.questions || [])[st.qIndex];
        const correct = q ? q.answer : 0;
        const wrong = [0,1,2,3].filter(i => i !== correct);
        const answer = knows() || rng() < 0.25 ? correct : pick(wrong);
        mem.quiz = { qIndex: st.qIndex, answer, salt: salt() };
        return act({ hash: quizCommitHashSync(answer, mem.quiz.salt),
          qIndex: st.qIndex }, 'commit');
      }
      if (st.reveals[bot] == null && mem.quiz.answer != null
          && (codes.every(c => st.commits[c]) || now >= st.deadline))
        return act({ answer: mem.quiz.answer, salt: mem.quiz.salt,
          qIndex: st.qIndex }, 'reveal');
      return null;
    }
    case 'wordguess': {
      if (bot === (st.hostCode || codes[0]) || !myTurn) return null;
      const common = [...'المنيهتربوعسفدقكجحخضغطزثذشظصؤئءآأإ'];
      const rest = common.filter(ch =>
        !st.guessed.includes(ch) && !st.wrong.includes(ch));
      return rest.length ? act({ letter: knows() ? rest[0] : pick(rest) }) : null;
    }
    case 'dice': case 'snakes': case 'ludo': {
      if (kind === 'ludo' && st.pendingRoll) {
        if (!myTurn) return null;
        const roll = st.pendingRoll, tokens = st.tokens[bot] || [-1,-1];
        const idx = codes.indexOf(bot), offset = idx * 10;
        const scored = tokens.map((t, i) => {
          const can = t === -1 ? roll === 6 : t < 40 && t + roll <= 40;
          if (!can) return null;
          const dest = t === -1 ? 0 : t + roll;
          let s = dest;
          if (t === -1) s += 25;
          if (dest === 40) s += 60;
          if (dest < 40) {
            const abs = (dest + offset) % 40;
            for (const c of codes) {
              if (c === bot) continue;
              const oOff = codes.indexOf(c) * 10;
              if ((st.tokens[c] || []).some(x =>
                  x >= 0 && x < 40 && (x + oOff) % 40 === abs)) s += 50;
            }
          }
          return { v:i, s };
        }).filter(Boolean);
        if (!scored.length) return act({ pass:true });
        return act({ token: bestOf(scored) });
      }
      if (!myTurn) return null;
      if (!st.commit) {
        mem.nonce = salt() + salt();
        return act({ hash: diceCommitHashSync(mem.nonce),
          turnCount: st.turnCount }, 'commit');
      }
      if (st.commit.code === bot && mem.nonce)
        return act({ nonce: mem.nonce, turnCount: st.turnCount }, 'reveal');
      return null;
    }
    case 'colorcards': {
      if (hand.length > 0 && hand.length <= 2
          && !(st.calledLast || []).includes(bot))
        return act({ callLast:true });
      if (!myTurn) return null;
      const playable = hand.filter(c =>
        cardPlayable(c, st.topCard, st.currentColor));
      const chooseColor = () => {
        const counts = {};
        for (const c of hand) if (c.color !== 'wild')
          counts[c.color] = (counts[c.color] || 0) + 1;
        return CARD_COLORS.reduce((a, b) =>
          (counts[b] || 0) > (counts[a] || 0) ? b : a, 'red');
      };
      const playCard = card => act({ play: cardFace(card), playId: card.id,
        ...(card.color === 'wild' ? { color: chooseColor() } : {}) });
      if (st.drawnPending) {
        const drawn = playable.find(c =>
          c.id === priv.drawnCardId || cardFace(c) === priv.drawnCard);
        return drawn && rng() < 0.85 ? playCard(drawn) : act({ pass:true });
      }
      if (!playable.length) return act({ draw:true });
      const card = bestOf(playable.map(c => ({ v:c,
        s:(c.value === '+4' ? 5 : c.value === '+2' ? 30
          : c.value === 'skip' || c.value === 'reverse' ? 25
          : c.color === 'wild' ? 2 : 10 + (Number(c.value) || 0))
          + (hand.length === 1 ? 100 : 0) })));
      return playCard(card);
    }
    case 'okey': {
      if (!st.gostermeCode && st.discardCount === 0
          && hand.some(t => tileFaceStr(t) === st.indicatorTile) && knows())
        return act({ gosterme:true });
      if (!myTurn) return null;
      if (st.phase === 'draw') {
        const prevIdx = (codes.indexOf(bot) - 1 + codes.length) % codes.length;
        const pile = (st.discards || [])[prevIdx] || [];
        if (pile.length && knows()) {
          const face = pile[pile.length - 1];
          const tile = tileObject(face, 'bot-take');
          const before = arrangeOkeyHand(hand, st.okeyFace);
          const after = arrangeOkeyHand([...hand, tile], st.okeyFace);
          const covered = a => (a.groups || []).flat().length;
          if (covered(after) > covered(before)
              || after.suggestedDiscard !== tile.id)
            return act({ draw:'discard', takeDiscard:true });
        }
        return act({ draw:'pile', drawPile:true });
      }
      if (st.phase === 'discard' && hand.length === 15) {
        const a = arrangeOkeyHand(hand, st.okeyFace);
        // فحص الإنهاء مكلف: فقط إن غطّت المجموعات اليد تقريبًا
        if ((a.groups || []).flat().length >= 12) {
          const leftovers = (a.leftovers || []);
          const candidates = [...leftovers,
            ...hand.filter(t => !leftovers.includes(t))];
          for (const t of candidates) {
            const rest = hand.filter(x => x.id !== t.id);
            const melds = solveOkeyHand(rest, st.okeyFace);
            if (melds) return act({ finish:{ discard: tileFaceStr(t),
                discardId: t.id, melds: melds.map(g => g.map(x => x.id)) },
              finishTile: tileFaceStr(t) });
          }
        }
        const suggested = hand.find(t => t.id === a.suggestedDiscard);
        const tile = suggested && knows() ? suggested
          : pick(hand.filter(t => !isOkeyTile(t, st.okeyFace))) || pick(hand);
        return act({ discard: tileFaceStr(tile), discardId: tile.id });
      }
      return null;
    }
    case 'gomoku': {
      if (!myTurn) return null;
      const b = [...st.boardText];
      const mine = bot === codes[st.starterIndex] ? 'X' : 'O';
      const foe = mine === 'X' ? 'O' : 'X';
      const near = new Set();
      b.forEach((v, i) => {
        if (v === '.') return;
        const r = Math.floor(i / 15), c = i % 15;
        for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
          const r2 = r + dr, c2 = c + dc;
          if (r2 >= 0 && r2 < 15 && c2 >= 0 && c2 < 15
              && b[r2 * 15 + c2] === '.') near.add(r2 * 15 + c2);
        }
      });
      const cells = near.size ? [...near]
        : b.map((v, i) => v === '.' ? i : null).filter(v => v != null);
      const lineScore = (cell, mark) => {
        const r = Math.floor(cell / 15), c = cell % 15;
        let total = 0;
        for (const [dr, dc] of [[0,1],[1,0],[1,1],[1,-1]]) {
          let n = 1, open = 0;
          for (const s of [1,-1]) {
            let r2 = r + dr * s, c2 = c + dc * s;
            while (r2 >= 0 && r2 < 15 && c2 >= 0 && c2 < 15
                && b[r2 * 15 + c2] === mark) { n++; r2 += dr * s; c2 += dc * s; }
            if (r2 >= 0 && r2 < 15 && c2 >= 0 && c2 < 15
                && b[r2 * 15 + c2] === '.') open++;
          }
          total += [0,1,10,120,1500,100000][Math.min(n,5)] * (open ? 1 : 0.2);
        }
        return total;
      };
      const cell = bestOf(cells.map(i => ({ v:i,
        s:lineScore(i, mine) + lineScore(i, foe) * 0.9 })));
      return cell == null ? null : act({ cell });
    }
    case 'checkers': {
      if (!myTurn) return null;
      const mark = st.marks[bot];
      const legal = checkersMoves(st.boardText, mark, st.mustFrom);
      if (!legal.length) return null;
      const m = bestOf(legal.map(x => ({ v:x,
        s:(x.capture >= 0 ? 50 : 0)
          + (mark === 'b' ? Math.floor(x.to / 8) : 7 - Math.floor(x.to / 8)) * 2
          + (x.to % 8 === 0 || x.to % 8 === 7 ? 3 : 0) })));
      return act({ from: m.from, to: m.to });
    }
    case 'dominoes': {
      if (!myTurn) return null;
      const options = [];
      for (const t of hand) {
        if (!st.ends) options.push({ v:{ play:t.a + '-' + t.b, side:'R' },
          s:t.a + t.b + (t.a === t.b ? 5 : 0) });
        else for (const side of ['L','R']) {
          const end = side === 'L' ? st.ends[0] : st.ends[1];
          if (t.a === end || t.b === end)
            options.push({ v:{ play:t.a + '-' + t.b, side }, s:t.a + t.b });
        }
      }
      if (options.length) return act(bestOf(options));
      if (priv.deck && priv.deck.length) return act({ draw:true });
      return act({ pass:true });
    }
    case 'sudoku': {
      if (!priv.solution) return null;
      const solved = st.solvedCells[bot] || [];
      const blanks = [...st.puzzle].map((v, i) => v === '0' ? i : null)
        .filter(i => i != null && !solved.includes(i));
      if (!blanks.length) return null;
      const cell = pick(blanks);
      const correct = Number(priv.solution[cell]);
      const digit = knows() ? correct
        : pick([1,2,3,4,5,6,7,8,9].filter(d => d !== correct));
      return act({ cell, digit });
    }
    case 'crossword': {
      if (!priv.solution) return null;
      const blanks = [...st.grid].map((v, i) => v === '.' ? i : null)
        .filter(i => i != null);
      if (!blanks.length) return null;
      const cell = pick(blanks);
      const correct = priv.solution[cell];
      const letter = knows() ? correct
        : pick([...'ابتثجحخدذرزسشصضطظعغفقكلمنهوي'].filter(ch => ch !== correct));
      return act({ cell, letter });
    }
    case 'race2048': {
      if (now >= st.deadline) return act({ finish:true });
      const grid = (st.grids && st.grids[bot]) || [];
      const dirs = ['L','R','U','D'].map(d => {
        const r = slide2048(grid, d);
        const empty = r.grid.filter(v => !v).length;
        const max = Math.max(...r.grid, 0);
        return { v:d, s:r.changed ? r.gained + empty * 8 + max : -1 };
      }).filter(x => x.s >= 0);
      if (!dirs.length) return null;
      return act({ dir: bestOf(dirs) });
    }
    case 'battleship': {
      mem.battle = mem.battle || {};
      if (st.phase === 'place') {
        if (st.commits[bot]) return null;
        if (!mem.battle.placement) {
          for (let attempt = 0; attempt < 200 && !mem.battle.placement; attempt++) {
            const draft = Array(64).fill('.');
            let okPlace = true;
            for (const len of [3,3,2]) {
              let placed = false;
              for (let t = 0; t < 100 && !placed; t++) {
                const horiz = rng() < 0.5;
                const r = Math.floor(rng() * 8), c = Math.floor(rng() * 8);
                const cells = [];
                for (let i = 0; i < len; i++) {
                  const r2 = r + (horiz ? 0 : i), c2 = c + (horiz ? i : 0);
                  if (r2 > 7 || c2 > 7) { cells.length = 0; break; }
                  cells.push(r2 * 8 + c2);
                }
                const touches = cells.some(cell => {
                  const cr = Math.floor(cell / 8), cc = cell % 8;
                  return [[0,0],[-1,0],[1,0],[0,-1],[0,1]].some(([dr,dc]) => {
                    const r2 = cr + dr, c2 = cc + dc;
                    return r2 >= 0 && r2 < 8 && c2 >= 0 && c2 < 8
                      && draft[r2 * 8 + c2] === 'S';
                  });
                });
                if (cells.length && !touches) {
                  cells.forEach(cell => draft[cell] = 'S');
                  placed = true;
                }
              }
              if (!placed) { okPlace = false; break; }
            }
            if (okPlace && validPlacement(draft.join('')))
              mem.battle.placement = draft.join('');
          }
          mem.battle.salt = salt();
        }
        return act({ hash: sha256HexSync(
          mem.battle.placement + ':' + mem.battle.salt) }, 'commit');
      }
      if (st.phase === 'battle') {
        if (st.pendingShot && st.pendingShot.by !== bot)
          return act({ answer:true,
            hit: (mem.battle.placement || '')[st.pendingShot.cell] === 'S' });
        if (!myTurn || st.pendingShot) return null;
        const shots = st.shots[bot] || [], hits = st.hits[bot] || [];
        const unknown = Array.from({ length:64 }, (_, i) => i)
          .filter(i => !shots.includes(i));
        const targets = [];
        for (const h of hits) {
          const r = Math.floor(h / 8), c = h % 8;
          for (const [dr,dc] of [[-1,0],[1,0],[0,-1],[0,1]]) {
            const r2 = r + dr, c2 = c + dc;
            if (r2 >= 0 && r2 < 8 && c2 >= 0 && c2 < 8
                && unknown.includes(r2 * 8 + c2)) targets.push(r2 * 8 + c2);
          }
        }
        const parity = unknown.filter(i =>
          (Math.floor(i / 8) + i % 8) % 2 === 0);
        const pool = targets.length && knows() ? targets
          : parity.length && knows() ? parity : unknown;
        return pool.length ? act({ cell: pick(pool) }) : null;
      }
      if (st.phase === 'reveal' && !(st.reveals || {})[bot]
          && mem.battle.placement)
        return act({ placement: mem.battle.placement,
          salt: mem.battle.salt });
      return null;
    }
    case 'drawguess': {
      if (bot === st.drawerCode) return null;
      if (now >= st.deadline) return null;
      const guessed = (st.guesses || []).map(g => g.text);
      const word = priv.word || '';
      const chance = skill * 0.18;
      if (word && rng() < chance) return act({ guess: word });
      const pool = DRAW_WORDS.filter(w =>
        w !== word && !guessed.includes(normalizeArabicWord(w)));
      return pool.length ? act({ guess: pick(pool) }) : null;
    }
    case 'outsider': {
      if (st.phase === 'question') {
        if (!myTurn) return null;
        const others = codes.filter(c => c !== bot);
        return act({ ask: pick(others), text:'ما رأيك فيها؟' });
      }
      if (st.phase === 'vote') {
        if ((st.voted || []).includes(bot)) return null;
        const others = codes.filter(c => c !== bot);
        const target = bot !== priv.outsiderCode && knows()
          ? priv.outsiderCode : pick(others);
        return act({ vote: target });
      }
      if (st.phase === 'guess' && bot === priv.outsiderCode) {
        const options = st.options || [];
        const guess = knows() ? priv.word : pick(options);
        return guess ? act({ guess }) : null;
      }
      return null;
    }
    case 'huroof': {
      const myTeam = (st.teams || {})[bot];
      if (myTeam !== st.turnTeam) return null;
      if (st.phase === 'pick') {
        const free = st.owner.map((v, i) => v === 0 ? i : null)
          .filter(i => i != null);
        if (!free.length) return null;
        const cell = bestOf(free.map(i => {
          const own = huroofNeighbors(i)
            .filter(j => st.owner[j] === myTeam).length;
          const r = Math.floor(i / 5), c = i % 5;
          const edge = myTeam === 1
            ? (r === 0 || r === 4 ? 8 : 0) : (c === 0 || c === 4 ? 8 : 0);
          return { v:i, s:own * 12 + edge + (i === 12 ? 4 : 0) };
        }));
        return act({ action:'pick', cell });
      }
      if (st.phase === 'question' && st.question) {
        const correct = st.question.correctIndex;
        const wrong = [0,1,2,3].filter(i => i !== correct);
        return act({ action:'answer',
          choice: knows() ? correct : pick(wrong) });
      }
      return null;
    }
    case 'mathrace': {
      if (!myTurn) return null;
      const q = mathQuestion(st.seed, st.qIndex || 0);
      const wrong = q.choices.filter(c => c !== q.answer);
      return act({ answer: knows() ? q.answer : pick(wrong) });
    }
    case 'numguess': {
      if (!myTurn) return null;
      let lo = 1, hi = 100;
      for (const e of st.guesses || []) {
        if (String(e.hint).startsWith('أكبر')) lo = Math.max(lo, e.value + 1);
        else if (String(e.hint).startsWith('أصغر'))
          hi = Math.min(hi, e.value - 1);
      }
      if (lo > hi) { lo = 1; hi = 100; }
      return act({ guess: difficulty === 'easy'
        ? lo + Math.floor(rng() * (hi - lo + 1))
        : Math.floor((lo + hi) / 2) });
    }
    case 'highcard': {
      if (!myTurn) return null;
      return act({ draw: true });
    }
    case 'baloot': {
      if (!myTurn) return null;
      const myHand = handStrings('baloot', hand);
      if (st.phase === 'bid1' || st.phase === 'bid2') {
        const flipSuit = balootSuit(st.flipCard);
        let sunScore = 0, hokmScore = 0;
        for (const c of myHand) {
          sunScore += balootPoints(c, '');
          if (balootSuit(c) === flipSuit)
            hokmScore += balootPoints(c, flipSuit);
        }
        const bar = difficulty === 'easy' ? 30 : 22;
        if (sunScore >= bar + 8) return act({ bid:'sun' });
        if (st.phase === 'bid1' && hokmScore >= bar)
          return act({ bid:'hokm' });
        if (st.phase === 'bid2') {
          for (const suit of BALOOT_SUITS) {
            if (suit === flipSuit) continue;
            const sc = myHand.filter(c => balootSuit(c) === suit)
              .reduce((s, c) => s + balootPoints(c, suit), 0);
            if (sc >= bar) return act({ bid:'hokm', suit });
          }
        }
        return act({ bid:'pass' });
      }
      const legal = balootLegal(myHand, st.trick || [], st.trump || '');
      if (!legal.length) return null;
      // أرخص ورقة قانونية (يحتفظ بالشرف)
      const card = legal.reduce((best, c) => {
        const cost = balootPoints(c, st.trump || '') * 10
          + balootStrength(c, st.trump || '')
          + (difficulty === 'easy' ? rng() * 30 : 0);
        return cost < best.cost ? { card:c, cost } : best;
      }, { card: legal[0], cost: Infinity }).card;
      return act({ card });
    }
    case 'carrom': {
      if (!myTurn) return null;
      return act(carromBotAim(st.discs || [], codes.indexOf(bot),
        difficulty !== 'easy', rng));
    }
    default: return null;
  }
}
