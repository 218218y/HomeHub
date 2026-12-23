# HomeHub — מצב הרפקטור והחלטות מחייבות

**עודכן:** 23.12.2026 (סעיף 0). סעיפים 1–6: 10.12.2026, לאחר Refactor 15. **בסיס:** `HomeHub(20261210-074831).zip`, SHA-256 `6786750e5f36de769442afc48020526b3344d36112ce54e3696fbb65abb9edc8`.

מסמך זה מחליף את 15 מסמכי `refactor-phase-01.md` עד `refactor-phase-15.md`, שלושת מסמכי `ci-regression-*` ואת `local-update-timeout-20261210.md`. הוא מרכז החלטות תקפות, תיקונים חשובים, ראיות היסטוריות ומגבלות. פרטי ניסוי מלאים, פקודות ישנות וגיבובי ארכיוני ביניים נשמרים בהיסטוריית Git ובארכיוני המקור; אין צורך להעתיקם לתוך כל חבילת הפצה. הוא אינו מחליף את [מדריך התפעול](operations.md), [הארכיטקטורה](architecture.md), [חוזי API](api.md), [מטריצת הקבלה](acceptance.md), [אימותי עבר](verification.md) או מדריכי האפליקציות. לשאר העבודה קיימת תכנית השלמה נפרדת `HomeHub_Remaining_Work_HE.txt` (מסמך להעברה לביצוע).

כל 18 קובצי Refactor 15 קיימים בארכיון זה ותואמים לתיקון לאחר נרמול סופי שורות. סקירת הבסיס עסקה במקור ובתיעוד. רוב ההרצות ההיסטוריות נעשו ב-Linux, ב-Node 22.16.0 וב-TypeScript 5.8.3. ראיות השחרור חייבות להגיע מתוצר ומהקומיט המדויקים. עבור `45bc143` עברו [Windows Quality](https://github.com/218218y/HomeHub/actions/runs/48510580134) ו-[Windows Candidate](https://github.com/218218y/HomeHub/actions/runs/48510692768).

## 0. מצב נוכחי — 23.12.2026

בסיס הבדיקה הוא `13a921f`, שעבר ב־main את Windows Quality ואת Windows Candidate. מאז 17.12 התווספו סנכרון העדפות מצלמה, השואב הראשי, כינויי קיצורים, ברירות מחדל לניקוי ותזמונים ביתיים, וקריאות הענן אינן נועלות עוד את רשומת הבית. מצב המיגרציות נמצא ב־[security-model.md](security-model.md).

### מה השתנה בשלב הייצוב

- **לולאת המפקח:** הסדר נקבע ב־`supervisor.mjs` ומורץ ב־`supervisor-turn.mts`. כשל של צעד אינו עוצר את הצעדים שאחריו ואינו מפיל את המפקח. הוא נרשם ביומן האירועים פעם אחת בשם `loop:<צעד>` עם קוד הסיבה, וההתאוששות נרשמת אחרי דקה בלי כשל. כשההתאוששות הראשונית נכשלת או כשמצב הניסיון אינו ידוע, אין נגיעה ברכיבים. צעד שאינו מסתיים לעולם עדיין מעכב את הלולאה; הבידוד מכסה שגיאות ולא תקיעה.
- **החלפת תיקייה מותקנת:** ‏`DirectoryReplacement.cs` מנסה שוב עד 5 שניות כשהתיקייה בשימוש, ואז מחזיר את השגיאה ואת הגרסה הקודמת.
- **בדיקת המתקין:** ‏8 מתוך 13 כשלי Candidate האחרונים היו `EPERM` בשינוי שם תיקיית Platform מיד אחרי עצירה. המחזיק עדיין אינו ידוע. הבדיקה מאפשרת אותן 5 שניות ורושמת את שם התוכנה המחזיקה דרך Windows Restart Manager.

### פתוח בשלב הייצוב

- `Timed out waiting for HomeHub: wait` נצפה פעם אחת ב־21.12 ולא הוסבר. מעתה השגיאה כוללת את מצב המארח ואת חמשת אירועי המארח האחרונים.
- 10 הרצות Candidate רצופות בלי `EPERM`.

## מצב ב־17.12.2026

בסיס העבודה הוא `cb51793730f7a5dfe34ba3324d8e3cd011849368`. אין התאמת תוכן מוכחת לארכיון `HomeHub(20261217-130105).zip` בעל SHA-256 ‏`414cb961c6683624337ce50c64934ca4af627d804b85e1475226d7bae2bb88fc`. התוצאות הקודמות אינן אישור לארכיון.

ב־L20 שוחזרה בקשת הסרה בעקבות נתק והגעה לכתיבת מפה מדומה לאחר פקיעת חלון התנועה. [בדיקת הדפדפן](../apps/dreame/tests/reliability.spec.ts), [תרחיש המתאם](../tests/cluster/dreame-history-run.test.mjs), [בדיקות PostgreSQL](../tests/cluster/dreame-map-hold.sql) ו[בדיקות המנוע](../apps/dreame/services/dreame-engine/src/exclusion_run/release.rs) מכסות חלקים שונים של המסלול. [תנאי פריסה ושחזור](../apps/dreame/docs/native-shortcuts.md) כוללים את מיגרציה 040. אין אישור לפריסה חיה, להתקנה ולנסיגה על מחשב מבודד, למדידת הפסקות פיזיות או להרצת 72 שעות. ראיות CI משויכות לכל PR ולקומיט שלו.

[תיקון L20](https://github.com/218218y/HomeHub/pull/189) עבר את כל 15 משימות [Windows Quality](https://github.com/218218y/HomeHub/actions/runs/50064462489) בקומיט `e894775`. [Windows Candidate](https://github.com/218218y/HomeHub/actions/runs/50064462537) הוא מסלול נפרד.

[שינוי הכרטיסים והמצלמות](https://github.com/218218y/HomeHub/pull/190) נבדק ב[Windows Quality](https://github.com/218218y/HomeHub/actions/runs/50066860625) בקומיט `a3a397b`. הכרטיסים הכלליים משתפים עם היישומים את פענוח הסירוב בשער. ראיות נבדקות ב[בדיקות הכרטיסים](../tests/native-shortcuts.test.mjs) וב[חוזה התשובה](../tests/device-client.test.mjs). הקורא המשותף משמש גם בכניסה לשער ובמצלמות. [בדיקות הדפדפן](../tests/device-ui.test.mjs) מדמות חזרת שעון לאחור ורענון אחרי חזרה למסך. לא הוסרו מסלולי תאימות או נתוני משתמש.

[בדיקת הכיסוי](../tests/registry.test.mjs) משווה את קובצי שרת Hub ואת מודולי המצלמה שהוגדרו בה מול פלט `tsc --listFilesOnly` ובודקת את הנחיות הבדיקה בפועל. שרת Hub נבדק במסגרת `tsconfig.platform.json`. קוד הדפדפן של Hub נבדק בנפרד. ב־Climate הוסרה החרגת F821 לכל הקובץ.

## ארכיון ההחלטות מ־16–17.12.2026

סעיף זה הוא רשימת העבודה הפתוחה. הטבלה שבסעיף 1 והסעיפים שאחריו מתארים את המצב ב־10.12.2026.

**החלטה (16.12.2026):** סנכרון ותיאום ניקוי נשארים רק לשואב L20. אין צורך בסנכרון לשואב השני, ולכן הרחבה לריבוי שיוכים (B1) בוטלה. המנוע המקומי הנפרד לכל שואב נשאר.

### מוזג ל־main

| PR | תוכן |
|---|---|
| #168 | בדיקות Rust מאמתות את תשובת ההפעלה ומכסות שיוך בלתי קריא |
| #169 | פיצול קוד Dreame: JavaScript ראשוני 624→524 kB (‏188→161 kB ב־gzip) |
| #170 | תאימות מצלמות מרחוק, ובדיקה שכל route חדש מקבל החלטת הרשאה |
| #171 | סיבה מדויקת לסירוב השער: צפייה בלבד או מחשב הבית בלבד |
| #172 | הצמדת GitHub Actions ל־SHA |
| #173 | AirCare מאתר מטהר שקיבל כתובת חדשה, לאחר אימות במפתח שלו |
| #174 | `serde_json` 1.0.157 ‏(RUSTSEC-2026-0649, ‎-0650, ‎-0659) והחלפת גרסאות שנמשכו על ידי מפרסמיהן |

### הושלם בהמשך (16.12.2026)

| סעיף | מה נעשה |
|---|---|
| איכות Rust (§3) | מנוע Dreame מפורמט ונקי מ־Clippy ב־1.100.1 הנעול. `cargo fmt --check` ו־`cargo clippy -- -D warnings` הם שער ב־job ‏`dreame-rust`. ‏`exclusion_run.rs`, ‏`device_settings.rs` ו־`main.rs` פוצלו למודולים והבדיקות שלהם עברו לקבצים נפרדים |
| מצלמות (B2) | `device-service.mjs` פוצל לקלט בקשות, נתיבי הקלטה, נתיבי ארכיון ורענון קטלוג. מגבלות קצב, השהיות חוזרות ומועדי ניקוז נמדדים בשעון מונוטוני ואינם מושפעים מתיקון שעון המחשב. סקירת timers ו־listeners בשירות המכשירים: כולם מנוקים בסגירה או חד־פעמיים. נוסף נוהל סריקה ידני לשני בינאריי Go ב־[dependency-maintenance.md](dependency-maintenance.md) |
| הרשאות (A4) | השער מסמן לכל עמוד את תפקיד החשבון. ב־Climate, ‏Lighting, ‏Switcher ו־Dreame פקדי השליטה מושבתים מראש בחשבון צפייה ומוצג הסבר; קריאות נשארות זמינות. האכיפה נשארת בשרת |
| תרחישי כשל ל־L20 (A3) | הבדיקות ב־`tests/cluster/dreame-history-run.test.mjs` מכסות תשובה שאבדה, שינה וחזרה, מחשב יורש, השהיה/המשך/עצירה ושחזור אזור אסור. נוספו שלוש שחסרו: נפילת ענן באמצע שלב, החלפת שואב בין שלבים, ושחזור מפה של מחשב יורש כששואב אחר נבחר |
| Python (B3) | בדיקות למעברי שעון קיץ וחורף ב־`test_scheduler_dst.py`, ובדיקות למזגן שקיבל כתובת IP חדשה. גיבוי SQLite ומנגנון המיגרציות כבר קיימים ב־Platform ומתועדים ב־[מדריך התפעול](operations.md) |
| אבטחה וגיבוי (B4) | [מודל איומים ומטריצת נתונים ניידים](security-model.md). מיגרציות הייצור נבדקו בקריאה בלבד: 001–008 ו־014–037 מותקנות, ‏009–013 שייכות לפיילוט ב־sandbox |
| CI (§10) | נמדד על 12 ריצות מוצלחות של Windows Quality: ‏3–5 דקות מקצה לקצה. ה־job הארוך הוא `dreame` ‏(265–305 שניות), אחריו `platform-and-camera` ‏(180–235) ושני jobs של דפדפן (כ־190–200). ה־jobs כבר מקבילים ואין כרגע צוואר בקבוק שמצדיק מטמון נוסף |

### נותר: דורש את המחשבים והמכשירים

1. **בנייה והתקנה (A1):** בדיקת Windows Candidate, התקנה נקייה, עדכון מחשב קיים עם נתונים, rollback ושחזור מגיבוי, והתאמת הגרסאות המוצגות בניהול.
2. **DND וקיצורים מקוריים (A1):** בשני השואבים, לפי `selectedSource`, ‏`taskListShape`, ‏`dndPresentation` ו־`engineVersion`; חלון חוצה חצות, כמה חלונות, ושינוי מהאפליקציה המקורית. עורך הקיצורים: קריאה, יצירה, עריכה ושמירה מול גרסת מפה.
3. **תרחישי כשל ל־L20 בחומרה (A3):** מעבר L20→X40→L20, השהיה/המשך/עצירה מכל מחשב, שינה וחזרה של המבצע, נפילת ענן ושחזור אזור אסור. הלוגיקה מכוסה בבדיקות אוטומטיות; נדרשת קבלה מול השואב.
4. **גישה מרחוק (A4):** דיבור, הקלטה, איכות, כיבוי, PTZ ומסך מלא במצלמות, קיצורי Dreame ושאר המכשירים, בחשבון צפייה ובחשבון שליטה; ניתוק שידורים פעילים ביציאה.
5. **ביצועים (A5):** מדידת טעינה מקומית, דרך השער ובטלפון; טעינת מסכים דחויים בלשונית שנשארה פתוחה בזמן עדכון.
6. **Python (B3):** איתור AirCare מול מטהר אמיתי; Switcher ללא הפעלה חוזרת אחרי תשובה שאבדה או אתחול; Lighting עם שני מחשבים ותזמון.
7. **מצלמות (B2):** קבלה בחומרה: שתי עדשות, 2–3 לקוחות, הקלטות SD, ניתוק IP, שינה ועצירת מנוע.

### הושלם לפי עדכון התכנית השני (16.12.2026)

| סעיף | מה נעשה |
|---|---|
| חוזה Climate (2.1) | כל תשובת API עוברת decoder. תוצאות תרחיש מאומתות מול המכשירים שנשלחו, ותשובה חסרה היא "לא ידוע". ניסיון חוזר מוצע רק לכשל שקדם לשליחה, ותרחיש שהשתנה מאז שהוצג נדחה לפי `revision` |
| שעון קיץ (2.2) | שעת *סיום* שנופלת בשעה שאינה קיימת נדחית לדקה החוקית הראשונה (03:00). שעת *התחלה* כזו מדלגת על הטווח כולו. כיבוי שנדחה מוותר לפקודה אחרת שמועדה באותה דקה. אותו כלל במתזמן, בתכנית ה־cluster ובמאמת ה־SQL ‏(מיגרציה 038) |
| התקנת קול ב־Dreame (2.3) | ניסיון התקנה נרשם ביומן אטומי לכל שואב לפני השליחה ושורד אתחול מנוע. יומן שאינו קריא חוסם התקנה. היומן אינו מועבר בין מחשבים |
| הרשאות (2.4, 5) | דף מרוחק אינו מציע פקודות עד שתפקיד החשבון ידוע. נבדקים הורדת תפקיד בזמן חיבור פתוח וסגירת זרמים ביציאה |
| תיאום L20 (3) | [טבלת המצבים והמעברים](../apps/dreame/docs/coordinated-run-states.md). נוספו בדיקות למחשב מועדף שחוזר באמצע שלב, מבצע ישן שמתעורר אחרי יורש, מפה שנערכה מבחוץ ועצירה בזמן שחזור. המתאם פוצל למודולי `dreame-run-*` בלי שינוי התנהגות |
| מצלמות (4) | `cameras.js` פוצל: סקירת הקלטות בכרטיס, אבחון השירות ומדדי ניגון. לא שונו נגנים, codecs או leases |
| Python (6) | ב־Climate וב־Lighting לוגיקת התזמונים, התרחישים/פרופילים והגיבוי עברה לשירותים ללא תלות ב־FastAPI. ב־Switcher וב־AirCare ההפרדה כבר קיימת (`control.py`, ‏`devices.py`) ולא בוצע פיצול |
| טיפוסים (7) | מודולי השער לחשבונות, TLS והעברת בקשות, וכן `release-trust`, נבדקים ב־`check:platform` במצב strict |
| הפצה (8) | קובץ ריצה של Wrangler שנכנס בטעות למאגר הוסר ממנו. `.gitignore` כבר מחריג את התיקייה |

### הושלם לפי התכנית השלישית (16.12.2026)

עמודת הראיה מבדילה בין שלוש רמות: **אוטומטי** — נבדק בבדיקות שרצות בלי חומרה; **מקור** — נכתב ונבדק סטטית או בסביבת פיתוח, בלי ריצה על התקנה אמיתית; **ייצור** — נבדק מול המערכת הפרוסה.

| סעיף | מה נעשה | ראיה |
|---|---|---|
| מצב בטיחות (P0-01) | יומן התקנות הקול, קבלות הפקודה של Dreame ויומן הכיבוי של המצלמות נכללים בצילומי הנתונים, ובעדכון, rollback ושחזור נלקחים תמיד מהדור הפעיל ולא מהעותק ההיסטורי. שחזור אסון בלי דור קריא חוסם התקנת קול. ראו [מודל האבטחה](security-model.md) | אוטומטי: `tests/safety-state.test.mjs` ובדיקות Rust. מקור: rollback ושחזור על התקנה אמיתית |
| בדיקת המתקין (P0-02) | Windows Candidate מופעל לפי כל מה שנארז, גם ב־push ל־main. בדיקה משווה את רשימת הנתיבים למקורות האריזה | אוטומטי: `tests/candidate-inputs.test.mjs` |
| מיגרציה 038 (P0-03) | הוחלה על הייצור וגופי הפונקציות אומתו מול קובץ המאגר | ייצור |
| סריקת תלויות (P0-03) | workflow שבועי: ‏npm audit, ‏pip-audit, ‏cargo-audit ו־govulncheck על שני בינאריי Go שנארזים, עם SBOM ל־npm | ראו את הריצות של `dependency-audit.yml` |
| תוצאות פקודה (P1-04) | "לא נשלח" נאמר רק על סטטוס שקודם לשליחה *וגם* גוף שגיאה של HomeHub. תשובות נקראות עד תקרת גודל. ב־Climate כל פעולות התרחיש מאומתות לפני הפקודה הראשונה. המצלמות מאמתות תשובות מתח, שליטה, איתור ותוויות | אוטומטי |
| רעננות והרשאה (P1-05) | Climate מזהה socket שותק אחרי 45 שניות ומשבית תרחישים בלי חיבור. דף פתוח מאבד פקדים כשהחשבון הופך לצפייה: בסירוב של השער, בחזרה ללשונית ובבדיקה פעם בדקה | אוטומטי: החוזים ב־Node ובדיקת הדפדפן של Climate |
| טיפוסים (P1-08) | `supervisor.mjs`, ‏`data`, ‏`integrity`, ‏`paths`, ‏`transfer-data`, ‏`restore-journal`, ‏`release-store`, ‏`backup-export`, ‏`backup-policy`, ‏`directory-replacement`, ‏`events` ו־`faults` נבדקים ב־`check:platform` במצב strict | אוטומטי: `tsc` |

### הושלם לפי התכנית הרביעית (16.12.2026)

| סעיף | מה נעשה | ראיה |
|---|---|---|
| Go במכשיר המצלמות (P0-2) | `camera-device.exe` נבנה עם Go 1.26.12. סריקת התלויות רצה גם על PR שנוגע בקובצי נעילה, בהצמדות Go או בסקריפטי הבנייה | אוטומטי: job ‏`go-binaries (camera-device)` עובר |
| שחזור ללא היסטוריה (P0-1) | שחזור למחשב חדש או מדור שאינו קריא אינו מסיק מהגיבוי מה נאמר למכשירים: כל מצלמה מסומנת לא מאומתת עד קריאה ממנה (`camera-power-unverified.json`), וריצת אזור אסור לא גמורה מועברת ל־`command-receipts/unreconciled-exclusion-runs` כדי שהמנוע לא יערוך מפה מיוזמתו. rollback למנוע בלי יומן קול (`voiceHold` ב־manifest) ממתין כל עוד התקנת קול עשויה לרוץ. `camera-address-recovery.json` נשאר צמוד ל־`go2rtc.yaml` שאותו הוא מתאר | אוטומטי: `tests/safety-state.test.mjs`, ‏`camera-power-state.test.mjs`. מקור: שחזור על התקנה אמיתית |
| ראיות שחרור (P0-3) | כל בדיקה בעלת שם בקובצי הבטיחות היא חובה בדוח השחרור, ובדיקה חדשה בקבצים האלה נכשלת עד שנרשמה. כל קובץ שאינו מפעיל את בניית המתקין זקוק לסיבה מפורשת | אוטומטי: `tests/build-evidence.test.mjs`, ‏`tests/candidate-inputs.test.mjs` |
| "לא נשלח" (P1-4) | מחליף את הכלל מהתכנית השלישית: רק מי שסירב רשאי לומר זאת, בכותרת `X-HomeHub-Dispatch: none`. השער מסמן סירובים שלפני העברה ליישום, Climate מסמן סירובים שלפני פקודה, ותשובת מסנן או proxy היא "לא ידוע". דף Climate חייב לציין את גרסת התרחיש שהציג | אוטומטי: Node, ‏Python ודפדפן |
| הרשאות חיות (P1-5) | אישור שנשאר פתוח ב־Climate נבדק מול החיבור בעת הלחיצה. דפי המצלמות ו־Dreame מאבדים פקדים כשהחשבון הופך לצפייה. רעננות מצב ההפעלה של מצלמה נמדדת בשעון מונוטוני | אוטומטי |
| טיפוסים (P2-7) | כל מודולי `platform/*.mjs` נבדקים ב־`check:platform` במצב strict, בלי `@ts-ignore` | אוטומטי: `tsc` |
| Python (P2-9) | Ruff מקובע (שגיאות תחביר ו־pyflakes) רץ בארבעת ה־jobs של Python. הגדרה ב־`.github/ruff.toml` | אוטומטי |

הערה לשחזור אסון: אם ריצת אזור אסור נקטעה לפני הגיבוי, ייתכן שאזור אסור זמני נשאר במפת השואב. הרשומה שמורה בתיקייה שלמעלה, ובדיקת המפה היא ידנית.

### הושלם לפי התכנית החמישית (17.12.2026)

| סעיף | מה נעשה | ראיה |
|---|---|---|
| מיקום השואב בחזרה לתחנה | בשלב `returning` לא התבקשה מפה חיה ולא נקראה מסגרת קיימת, ולכן הסמן קפא עד שהשואב נח בתחנה. המנוע קורא עכשיו מסגרת קיימת כל 3 שניות וביצוע מלא כל 20 שניות גם בחזרה לתחנה, בדיוק כמו בניווט ידני. עברתי על שאר השלבים שבהם השואב זז: ניקוי והשהיה נקראים כבר כ"עבודה", ניווט ונהיגה ידנית מכוסים, `stationBusy` עומד במקומו | אוטומטי: בדיקת Rust על כל הפאזות. **לא נבדק על שואב פיזי** |
| מפת הקיצורים הנייטיביים | התצוגה הקטנה צוירה בלי היפוך ציר ה־Y ובלי זווית המשתמש, ולכן הופיעה הפוכה ובלי שמות. נוספה מפה לקריאה בלבד שמשתמשת באותו טרנספורם ובאותה זווית שמורה כמו המפה הראשית, עם שמות כל החדרים ומספרי סדר | אוטומטי: Playwright בארבע זוויות (0/90/180/270), והבדיקה נכשלת כשהזווית מוטה ב־180° |
| כפתורי ההגדרות בקיצור | הכפתורים (מצב, סבבים, עוצמת שאיבה, רטיבות, מסלול) עוצבו מחדש כאריחי בחירה כמו אפשרויות הניקוי | אוטומטי: Playwright, וצילומי מסך בעברית, במובייל ובסיבוב |
| תלויות | ‏`actions/cache` 6.1.0 ו־`tokio` 1.54.2 (מחליפות את PR ‏#181 ו־#182 של הבוט) | אוטומטי: CI |
| שיחה במצלמה | חלון שאיבד מיקוד או הוסתר סגר את השיחה (`blur`, `visibilitychange`). עכשיו השיחה נסגרת רק בסגירת הדף, באובדן רשת, בלחיצה על הכפתור או בסיום הצפייה, ומדיניות החיסכון אינה מנתקת מצלמה שבשיחה. המיקרופון נשאר פתוח ברקע לפי בקשת הבעלים; Chrome מציג חיווי הקלטה. **לא נבדק בדפדפן אמיתי** | אוטומטי: בדיקות `live-talk` |
| אזור החרגה זמני לקיצור מקורי | כפתור לחוץ כברירת מחדל ליד **הפעל קיצור** מוסיף את אזור ההחרגה של קיצור פרטי למפה כהחזקה שנוצרה לריצה הזו, מתחיל את קיצור הענן רק אחרי שההחזקה אומתה והקיצור נקרא מחדש מול גרסת המפה החדשה, והמנוע במחשב המבצע מבקש את ההסרה כשהניקוי הסתיים. פירוט ב־[native-shortcuts.md](../apps/dreame/docs/native-shortcuts.md) | אוטומטי: Rust, SQL, ‏cluster, ‏Playwright. **מיגרציה 039 הוחלה בייצור; לא נבדק על שואב** |

### הערות סקירה של 17.12.2026 (נכתבו בלי היכרות מעמיקה עם הקוד): מה נבדק מול הקוד

| הערה | בדיקה מול הקוד | מה נעשה |
|---|---|---|
| כוונת האזור (שלב 1): ‏`zoneOn` מערבב כוונה, מוכנות והתאמה; מצב לא־מוכן מתחיל רגיל בשקט | נכון. כך נכתב בכוונה, וגם הבדיקה `unsupported` ציפתה לכך | שמונה מצבים (`off`, ‏`loading`, ‏`error`, ‏`none`, ‏`missing`, ‏`unavailable`, ‏`covered`, ‏`ready`). מי שביקש אזור שאינו ניתן להחלה מקבל שאלה מפורשת; ניקוי רגיל אינו נחסם. הבדיקה עודכנה להחלטה, ושאר הבדיקות לא הוחלשו |
| שגיאת קריאת התכניות נבלעת כרשימה ריקה | נכון | `loading` ו־`error` נפרדים מ־`none`. תכניות של מפה קודמת אינן מוצגות בזמן קריאה חדשה |
| `chosenZone` בוחר את הראשון כשהנבחר נמחק | נכון | אזור שנבחר ונעלם אינו מוחלף; נדרש בחירה (`missing`) |
| `usableZones` אינו הוכחת התאמה | נכון חלקית: זה אותו מבחן שבמסך הקיצורים הפרטיים, וההתאמה הגאומטרית נבדקת במנוע בעת ההחלה | נוספה בדיקת חדרים; הנוסח בקוד ובתיעוד אומר שאינו הוכחה |
| קישור `run.id` להחזקה (שלב 2) | נכון. מזהה ההחזקה הוא מזהה הבקשה (`#start` בתיאום), ולכן החוזה הקיים מספיק ואין צורך להרחיב את הקבלה | ההמתנה וההסרה פועלות רק על ההחזקה של הבקשה; החזקה זרה אינה נחשבת |
| `waitFor` ב־`Date.now`, ללא ביטול | נכון | שעון מונוטוני, ‏`AbortSignal`, וביטול בסגירת הדף או החלפת שואב; אחרי ביטול לא נשלח דבר |
| קריאה חוזרת שנכשלה והמטמון הקודם | נכון | הקריאה חייבת להצליח, ואין `problem`, לפני ההפעלה |
| שירות כוונה עמיד להפעלה מקורית | לא בוצע: שינוי ארכיטקטורה בפרוטוקול התיאום, ללא חומרה לאמת אותו | הצעדים המעבריים בוצעו; הפער מתועד ב־[native-shortcuts.md](../apps/dreame/docs/native-shortcuts.md) |
| ‏`ReleaseWatch` בזיכרון בלבד (שלב 3) | נכון, והקביעה שאתחול רק מעכב הייתה שגויה: אחרי אתחול הראיה השתנתה | הראיות עמידות: יומן פקודות, היסטוריית ניקוי וקטלוג היצרן. בלי ראיה ההחזקה נשארת עם הסרה ידנית. אין שחרור לפי זמן בלבד כשההיסטוריה אינה קריאה. בדיקה חוזרת של ההחזקה אחרי כל המתנה |
| המעקב "גלובלי ל־App" | נכון חלקית: הוא של מנוע השואב הנבחר, ופועל באותו מחזור כמו שחזור החזקות; כשנבחר שואב אחר במנוע המעקב ממתין | מתועד; זו התנהגות בטוחה (מאחר, לא מוקדם) |
| חוזי תשובה (שלב 4): ‏`api.ts` לפי סטטוס בלבד וגוף ללא גבול | נכון | הלקוח משתמש בקורא החסום המשותף ושומר הוכחת "לא נשלח". המנוע מסמן `X-HomeHub-Dispatch: none` רק בסירובים שלפני כל מטפל ובשמירת קיצור שמסתיימת לפני שליחה. סירוב לא מסומן של פקודה נבדק מול רשומת הפקודה: אין רשומה = לא התחילה שליחה, אחרת התוצאה לפי הרשומה, ואם אי אפשר לקרוא — לא ידוע |
| ‏`NativeShortcuts.save` מסווג 4xx כדחייה | נכון | דחייה רק עם הוכחה; אחרת "לא אושר" וקריאה חוזרת של הקטלוג |
| ‏`camera-role.js` ‏`response.json` ללא גבול | נכון | גוף הסטטוס מוגבל; איחוד עם המנגנון המשותף (שלב 7) טרם נעשה |
| תיעוד go2rtc סותר (שלב 5) | נכון | סעיף ממצאי האבטחה נכתב מחדש לפי הסריקה של הבינארי המיועד להפצה |
| בדיקות בטיחות חדשות כראיות הפצה | נכון | נרשמו ב־`scripts/test-suites.json`: בדיקת הגבלת גוף ב־`camera-role`, שתי בדיקות השיחה ב־`live-talk`, ושתי בדיקות סימון ההחזקה בתיאום |
| מיגרציה 039 ו־038 בייצור "לא אומתו" | אומתו מול השרת ב־17.12.2026: ‏`20261217083404 dreame_native_shortcut_under_map_hold` ו־`20261216171158 cluster_dst_range_end` ברשימת המיגרציות | כתוב ב־[security-model.md](security-model.md) |

**לא בוצע ומדוע** (דורש התקנה, חומרה, ריצה ממושכת או החלטת בעלים): שלב 6 (קבלה מערכתית: התקנה נקייה, עדכון, חזרה לאחור, שחזור, גרסאות מעורבות, שינה, נתק), שלב 7 (מודל מצב אחיד ואיחוד קורא התפקיד), שלבים 8–9 (פיצולים ותאימות אחורה: "רק לאחר קבלה"), שלב 10 (soak של 72 שעות והחלטות הפצה), וקבלת החומרה של שלב 3. הם נשארים ברשימות "נותר" למטה.

### תכנית "השלמת הרפקטור והקבלה המערכתית" (17.12.2026): סטטוס לפי שלב, מול `main`

הנתונים נבדקו מול הקוד ב־`main` אחרי PR ‏189–191. ארכיון התכנית (`HomeHub(20261217-130105).zip`) אינו זמין כאן, ולכן אין התאמת תוכן אליו.

| שלב | סטטוס | ראיה / מה נשאר |
|---|---|---|
| 01 קו בסיס | **לא הושלם** | אין קישור מוכח בין הארכיון לקומיט. ראיית CI משויכת לכל PR; Candidate אינו נבדק לפני מיזוג (כלל עבודה). נתוני בדיקה מסוננים ומדדי קו בסיס טרם נאספו |
| 02 אובדן תשובה תחת אזור | **הושלם בקוד** (PR ‏189) | הדף אינו מבקש הסרה כפיצוי על תשובה שאבדה; בדיקות: `reliability.spec.ts` (‏`lostStart`), ‏`tests/cluster/dreame-history-run.test.mjs`, ‏`dreame-map-hold.sql`, ‏`release.rs`. חלונות 5 ו־20 הדקות טרם נמדדו בחומרה |
| 03 בעלות עמידה על רצף ההפעלה | **חלקי** | מיגרציה 040 מוסיפה הרשאת התחלה אחת לבקשה, לבעל ולחלון (`shortcut_request/actor/until/admitted`) ויכולת `shortcut_v2`. **לא נבנה** יומן מעברים מלא כבתכנית (בעלות על כל שלב, מבצע יורש שמברר בלבד). מיגרציה 040 הוחלה בייצור ב־17.12.2026 (באישור הבעלים, בלי ריצה פעילה) |
| 04 קבלה על התקנה ושחזור | **לא בוצע** | דורש מכונה מבודדת |
| 05 חוזה תשובות אחד | **הושלם** (PR ‏187, ‏190 ופעולה זו) | קורא JSON חסום אחד (`shared/ui/bounded-json.js`) בכרטיסים, בשער, במצלמות, ב־Dreame ובחשבון Xiaomi של Camera. נותרו קריאות ללא גבול רק במקורות בינאריים או זרמים |
| 06 רעננות ותפקיד | **חלקי** | Switcher ו־Lighting לפי שעון מונוטוני (PR ‏190); היסטוריית AirCare מוגדרת לפי מכשיר (`usePolling` עם scope). **לא נבנתה** פונקציית זמינות טהורה אחת לכל המסכים; תרחישי Climate מרובה מזגנים ו־`cloud-web/site.js` לא נבדקו מחדש |
| 07 פיצול מסכים ומנועים | **חסום** | תלוי בקבלה בחומרה, ראו "חסום" למטה |
| 08 כיסוי ובדיקות | **חלקי** | כיסוי `tsc --listFilesOnly` נבדק ב־`registry.test.mjs`; הוסרה החרגת F821 ב־Climate. נותרו: תיעוד אבחון לפי requestId/runId, פיצול קובצי הבדיקות הגדולים |
| 09 הוצאת תאימות | **לא בוצע** | דורש הסכמת הבעלים (ניווט ישיר מהענן) |
| 10 הרצה של 72 שעות | **לא בוצע** | `scripts/Test-Soak.ps1`; דורש התקנה רצופה |

### גישה מרחוק דרך Tailscale: הכנה (17.12.2026)

הוחלט שגישה מרחוק היא ניווט ישיר לכתובת השער הפרטית, בלי iframe ובלי מעטפת Cloudflare. נוסף `Setup-Tailnet.bat` (`check`, ‏`peers`, ‏`prepare`, ‏`renew`, ‏`install-renewal`): הוא קורא את מצב Tailscale החי, בונה את הגדרת השער מכתובות מדויקות בלבד ומאמת אותה מול אותה מדיניות שהשער אוכף, מנפיק ומפרסם תעודה (המפתח הזמני נמחק), יוצר רק לפי בקשה כלל חומת אש מוגבל, ומזהה פקיעת מפתח, תעודה קרובה לפקיעה, לקוח שאינו ברשת וחיבור דרך relay. הוראות הקונסולה (HTTPS, פקיעת מפתח, מדיניות) והלקוחות (אנדרואיד, מחשב אחר) ב־[tailnet.md](tailnet.md). נבדק רק על פלט Tailscale מדומה; **לא נבדק מול Tailscale אמיתי, ולא הורצה הנפקה או חידוש**. מאזין כפול (LAN עם מעטפת Cloudflare יחד עם tailnet) לא נבנה.

### נותר: החלטות ופעולות של הבעלים

1. **עדכון המחשבים הביתיים** לגרסה שכוללת את תיקון שעון הקיץ, לפני 26.3.2027. מיגרציה 038 כבר בייצור.
   - **אזור החרגה זמני לקיצור מקורי:** מיגרציה 039 ‏(`20261217000100_dreame_native_shortcut_under_map_hold.sql`) הוחלה בייצור ב־17.12.2026 באישור הבעלים (בזמן ההחלה לא הייתה ריצה פעילה). נותר: כל המחשבים צריכים להתעדכן לפני השימוש בלחצן; מחשב מבצע ישן דוחה את ההחזקה החדשה.
   - **קבלה בחומרה בפיקוח של האזור הזמני:** מתי בדיוק נגמר קיצור מקורי רב־שלבי (מצב פנוי בין שלבים אינו ראיה לסיום, ראו native-shortcuts.md). ההסרה האוטומטית דורשת ניקוי שנראה, שקט רצוף של חמש דקות והיסטוריית ניקוי מאוחרת להחזקה; המדידה בפועל טרם נעשתה.
   - **מיגרציה 040** ‏(`20261217000200_dreame_shortcut_hold_guard.sql`, PR ‏189) הוחלה בייצור ב־17.12.2026 (גרסה `20261217154741`). נותר: עדכון מחשבי ה־L20 ל־Platform ו־Dreame הנוכחיים; לא נבדק עם שואב פיזי.
   - **ניסוי מפוקח ליציאה מהתחנה (L20):** הכלי והמדריך מוכנים ב־[dock-exit-experiment.md](../apps/dreame/docs/dock-exit-experiment.md). הורץ ב־17.12.2026: צעד השליטה מוציא את ה־L20 מהתחנה אך מושמעת הודעת נהיגה ידנית ומופעלת שאיבה; לחיצה על כפתור התחנה הפיזי הייתה התנהגות מקומית ללא פקודה ידועה. כפתור היציאה ב־Dreame משתמש כעת בצעד השליטה (ללא בחירת נקודה). לא נבדק על דגם אחר.
2. **Dependabot alerts** כבויות במאגר. הפעלה היא הגדרה ב־GitHub.
3. **הגנה מסיסמאות שדלפו** כבויה בפרויקט Supabase של הייצור. הפעלה היא הגדרת Auth בלוח הבקרה.
4. **ניווט ישיר מהענן למחשב** (במקום מסגרת, P2-09) משנה את מודל הגישה ולא ייעשה בלי הסכמה מפורשת.

### נותר: חסום עד קבלה בחומרה או ריצה ממושכת

1. **פיצול Dreame (P1-06)** מותנה בקבלה מול שני השואבים.
2. **פיצול הניגון החי במצלמות (P1-07):** ‏`cameras.js` עדיין מחזיק את מחזור החיים של הניגון והקטלוג. פיצול שם נוגע ב־leases ובהחלפת מנועים ומותנה בקבלה בחומרה.
3. **72 שעות soak ומדידות (P2-11)** ‏(`scripts/Test-Soak.ps1`) דורשות התקנה שרצה ברצף; לא הורצו.

### ממצאי אבטחה: סטטוס go2rtc (עודכן 17.12.2026)

הממצאים GO-2026-7037, ‏7038, ‏7039, ‏7049, ‏7051 ו־7052 נוגעים לבינארי הרשמי של go2rtc 1.11.0 (נבנה במעלה הזרם עם Go 1.27.4 ו־`golang.org/x/net` ‏0.63.0). HomeHub אינה מפיצה אותו: היא בונה go2rtc ממקור מקובע ב־`apps/camera/build/go2rtc` עם Go ‏1.26.12 ו־`x/net` ‏0.64.0 ‏(`go.mod`). הסטטוס נקבע לפי הסריקה, לא לפי ההצהרה: ה־job ‏`go-binaries (go2rtc)` בונה את הבינארי המיועד להפצה, מחשב SHA-256, וסורק אותו עם `govulncheck -mode=binary` ‏(גרסה 1.11.0), והוא עבר על PR ‏184 (‏17.12.2026). דוח הסריקה והגיבוב נשמרים כ־artifact ‏`audit-go2rtc-<sha>` לכל ריצה. בדיקת CI מפעילה את הבינארי על מקור מדיה מקומי ומאמתת את מסלול השידור דרך Camera. אימות ברשת עם מצלמות פיזיות מתבצע בבדיקות ההתקנה. עדכון Go או `x/net` מחייב סריקה חוזרת של הבינארי החדש; אין להסיק מגרסה בלבד. [GO-2026-7051](https://pkg.go.dev/vuln/GO-2026-7051) · [GO-2026-7052](https://pkg.go.dev/vuln/GO-2026-7052)

### נותר: קוד, בלי סיכון ידוע

1. **מצבי UI אחידים** בין האפליקציות ‏(current/stale/unavailable). ‏Lighting ו־Switcher משתמשים ב־`useDeviceFeed`; ב־Climate יש watchdog משלו כי ה־socket שלו משרת גם כתיבות אופטימיות.
2. **`mountedHtml`/`mountedCss`:** נשארים בכוונה כל עוד השער צריך להגיש חבילות אפליקציה ותיקות שאינן משתמשות בנתיבים יחסיים.
3. **איכות Python:** קיים lint בסיסי. אין עדיין type checker (mypy); להוסיף מודול אחר מודול.

## 1. מצב התחומים

| תחום בתכנית המקורית | מצב קוד | השער הפתוח העיקרי |
|---|---|---|
| 0, 11 — אימות וקבלה | Windows Quality ו-Windows Candidate עברו עבור `45bc143` | אימות הגרסה שתופץ, שחזור, חומרה ו-72 שעות soak |
| 1, 2 — אבטחה וחוזים | גבולות רבים הוקשחו | סקירת גבולות שנותרו, correlation, טיפוסים וכלים לכל השפות |
| 3 — Platform | מרשם פקודות/תיאום/שחזור קיים ומשופר | סגירת אחריות נותרת ואימות התקנה |
| 4A, 4B — שרת ומדיית מצלמות | קטלוג, leases, פקודות מתח בבעלות אחת, ויחידות Go למדיה ולהקלטות | פיצול תיאום נוסף ואימות בחומרה |
| 4C — React במצלמות | React מציג ציר ובחירת מצלמות בהקלטות, פקדי ניגון, כיוון ואיכות בשידור חי, הגדרות תצוגה, עריכת שם וחדר וחשבון Xiaomi המקומי | אימות מול מצלמות פיזיות לפי [בדיקות הקבלה של Camera](../apps/camera/VERIFICATION.md) |
| 5 — Dreame | חוזי TS, זהות מפות מקצה לקצה, יומן Rust והפרדת פקודות ומפות | אימות נהיגה, מפות ופקודות ברובוט פיזי |
| 6 — Python | שיתוף lifecycle, תזמון, outcomes | הפרדת API/domain/services/vendor והסמכה |
| 7 — Hub ואתר | שישה סוגי כרטיסים ישירים, נתיבים יחסיים לששת היישומים ומעטפת עם ניסיונות חיבור מבודדים | אימות באתר ובחומרה בפועל |
| 8 — Cluster | shadow ופיילוט Lighting main-power | שלושה מחשבים, הרחבה והחלטת offline |
| 9 — Tailnet | פיילוט חד-מחשב opt-in | תעודה/חומת אש/טלפון, multi-node לאחר Cluster |
| 10 — אחסון והפצה | seal, evidence, retention, build ו-cloud artifact | מדידות בנייה, חבילה חתומה ותרגיל שחזור |

## 2. ארכיטקטורה והחלטות שצריך לשמר

### שער, Platform ו-RPC (01–02, 08, 10–12)

- השער רוכש reservation כבר לפני resolution אסינכרוני של upstream; מגבלת 24 חיבורים כוללת pending. revoke/shutdown סוגרים pending ו-active; epoch ו-session authorization נבדקים שוב לאחר await. WebSocket נדרש ל-101, accept מדויק ו-upgrade תקין, ללא subprotocol/extensions לא מבוקשים. אין להגדיל מגבלה ללא מדידה. זיכרון התחברות 30 יום והרשאות קיימות נשמרים. [LAN](lan.md).
- `supervisor-policy.mts` מגדיר 42 פקודות ידועות, ארגומנטים, web/trial/shadow fences. `supervisor-dispatch.mts` מאמת registry פעם אחת ומשרת RPC ויומן תחזוקה באותו dispatch. wiring ב-`supervisor-maintenance.mts` וב-`cluster/supervisor-commands.mts`; supervisor נותר composition root. אין הרשאה אוטומטית מהוספת רכיב.
- RPC v1: 16,384 bytes לבקשה, 512,000 לתשובה, UTF-8 תקין, בדיקת מעטפת ו-serialization לפני headers. פלט פגום/גדול או failure reporter כושל לא מפיל handler. `responseUnavailable` = פעולה אולי בוצעה, לא retry signal; `diagnosticsUnavailable` = אין fault reference אמין. אין לחשוף פרטי קלט/סודות בשגיאות. [API](api.md).
- `portal-session.js` מסנכרן auth mutations, פוסל תוצאות ישנות ב-pagehide/logout, לא פותח מחדש controls בזמן status לא מאומת. 15s לקריאת status כולל import, 20s לפעולת auth. logout לא ודאי משאיר דרך logout מפורשת, לא הרשאה ישנה. הרשאת שרת נשארת סמכות יחידה. תשובת status מאומתת לפי מזהה, תפקיד, route, app, health.
- polling: `current` מסמיך כתיבה לפי הרשאות וזמינות; `refreshing` שומר מידע קודם של אותו resource לתצוגה בלבד; `stale`/`unavailable` הם כשל ממשי. resource חדש לא מקבל מידע של הקודם. timeout פוסל late result; worker לא חופף לעצמו עד settlement. קורא שאינו מתבטל עלול לעכב מחזור הבא; לא לפתוח workers ללא גבול. התרעות היסטוריות נשמרות עד acknowledgement, בנפרד מהודעת פעולה.
- canonical app entry redirects הם GET/HEAD לאחר auth/authorization בלבד, עם query; Camera נכנס ל-`/apps/camera/cameras/`, recordings עם trailing slash. לא להרחיב API allowlist. `mountedHtml` ו-`mountedCss` עדיין קיימים; הסרתם מותנית ב-base-path parity.
- `gateway-network.mts` מפריד LAN/this-pc/tailnet; TLS trust-boundary/source change סוגר listener ישן לפני ניסיון חדש, invalid settings מנקים דיווח ישן, expiry נבדק לפני backoff. שרשרת תקפה עד התפוגה המוקדמת בין התעודות. בהחלפה רגילה באותו trust boundary ניתן לשמור הקשר קודם תקף במהלך mismatch זמני, לא אחרי פקיעה. הגדרות אטומיות וגיבוי באמצעות `gateway-config.mjs`.

### מצלמות (03–05, 13–14)

- `recording-catalog-service.mts` בעל refresh/disk publication, cache advisory בלבד; שיתוף תוצאת native read, לא fallback של הלקוח הראשון. partial refresh שומר complete snapshot אחרון ומדווח deferred/retry deadline אמיתי. cache אינו סמכות playback. queue bounds: 12 catalogue jobs, 2 event jobs, 26 image jobs (2 executing + 24 waiting). אין הצהרת throughput מוכח; לשנות רק לפי מדידה.
- `camera-events.mts` מפענח metadata, scope/revision, interval/type; image refs opaque, מוגבלים ו-process-local; JPEG בדיקת framing/size בלבד. FIFO מבטל waiters אבל מחזיק capacity עד סיום worker. `native-camera-leases.mts` הוא registry פיזי משותף ל-shared/exclusive native workers; release לפי identity ו-monotonic waits. לא להחליף ב-lease מתחרה; go2rtc interests/control/power/recovery עדיין תחומים נפרדים. drain ממתין לסיום עבודה לפני drop cache.
- אותו `recordingPlayer`/`archiveController` בשני מסכי ההקלטות. `camera-http.js` מונע שגיאת null/prototype error; `archive-media-lifecycle.js` מנהל open/close משותפים, 25s open budget, ביטול late body ו-event wait; `archive-window.js`/`archive-stream.js` מאמתים receipts/track/timing/fragment/init/UTF-8. gap אינו מכוסה רק משום שהגיעו bytes; לשמר keyframes, clock, buffer והחלמה מהפריים האחרון המאומת. pause/play intent קובע, לא callback ישן. dispose סופי מסיר event listeners, observer, RAF, timers, object URLs ומדיה; close reusable שונה ממנו.
- `archive-timeline-model.js` הוא מודל זמן ופריסה DOM-independent, יום אמיתי ב-Israel timezone כולל DST hour כפול, coverage union ממיין עותק ושומר פערים. `archive-timeline.js` מנהל מחוות, בחירת יום וקפיצות על אותו מודל. React מציג את סרגל ההקלטות, בחירת היום וסימוני האירועים בשני המסכים. ביטול pointer capture/RAF/wheel commit/resize ב-hide, ו־dispose מפרק גם את עץ התצוגה.
- React מציג בכרטיס החי ניגון, השהיה, שמע, התאוששות, מצב, מעבר מנוע, בקרת מתח, כיוון ואיכות וידאו. במסך ההקלטות React מציג בחירת מצלמות, שעות זמינות ופקדים משותפים. הבקרים הקיימים מנהלים את נגן המדיה ואת פעולות המצלמה, כולל אישור לפני שינוי מתח. כלי Go שומר על אותו תהליך ואותו פרוטוקול, עם יחידות נפרדות לעיבוד המדיה ולחלון ההקלטה.
- `camera-inventory.js` מפענח רשימות, identity, capability, availability ו-revision; deadline 4500ms live / 8000ms recordings; pagehide פוסל לפני abort ו-pageshow ממתין settlement. missing בזמן stale אינו verified removal. orderCameraInventory שומר כל השורות התקפות כולל pending; בחירת recordings עד ארבע, בלי שתי עדשות של אותה מצלמה פיזית. `camera-catalog.mjs` דוחה כפילויות/מזהי פריסה לא תקינים ומבודד מקורות cache. `layout-preference.js` שומר `camera-hub.layout.v1`, fallback/legacy migration והעדפות שמע/מנוע/פריסות. מערך פריסות פגום אינו חוסם migration תקין.
- `archive-contracts.js` מאמת catalogue/seek/events/export בשלמותם לפני פרסום, תאריכים, timezone, unique/sorted clips, חציית חצות, seek covers instant, event bounds/type, 300 events max. קריאת body כפופה לאותו deadline. export NDJSON מוגבל ל-1 MiB, UTF-8, bounded lines, EOF תקין, terminal יחיד; ready לבדו אינו מספיק, success ואחריו failure אינו גורם הורדה. לשמר typed producer error וקודי התאוששות. הגבול לא נמדד מול SD איטי פיזי.
- `camera-public-assets.mjs` inventory יחיד ל-DEV ולמוצר; `web/tsconfig.media.json` בודק JS שהופרד ב-Strict/checkJs. React shell אינו הסבה מלאה: `public/cameras.js` ו-`recordings.js` עדיין מנהלים DOM. לא לשנות wire/codecs/credentials/storage formats רק לשם פיצול. [הקלטות](../apps/camera/ARCHIVE-PLAYBACK.md), [התאוששות](../apps/camera/CONNECTION-RECOVERY.md), [בדיקות מצלמות](../apps/camera/VERIFICATION.md), [איכות](../apps/camera/QUALITY-VERIFICATION.md), [דיבור](../apps/camera/TALK-VERIFICATION.md).

### Dreame (06, 15)

- `packages/api-contracts/decode.ts` הוא runtime decoder ל-HTTP/SSE, לא generic cast. `navigationMap: null` שולל navigation authority, שונה משדה חסר. malformed command reply = receipt lookup/uncertain, לא resend. map preferences require matching acknowledgement; drive status failure משבית תנועה חדשה ומשחרר hold לפי stop path.
- `map-repository.ts` application-owned, מפתח device/map/revision, coalescing, cancel אחרי subscriber אחרון, fence ל-late retry/clear, עד 12 entries עם active pinned, 8s read, 2–30s backoff, useSyncExternalStore. logout clear. geometry ישנה display-only. קריאת מפה חיה דורשת התאמה לשואב הנבחר ולגרסת המפה בשרת, והמאגר מאמת את הזהות בתשובה. התזמונים משתמשים באותו מאגר כמו לוח השליטה והנהיגה.
- `services/dreame-engine/src/journal.rs`: mutex מקומי, canonical UUID filename, bounded JSON (1024-byte read limit קיים), immutable receipt identity/stage בעת החלפת reserved receipt, אין dispatch stage regression. per-device scan לא מדלג על רשומה פגומה; retention שומר corrupt/unresolved/unrelated. schema נשמר כולל optional legacy fields. רשומה לא אמינה עלולה לחסום schedule API עד בדיקה, לא למחוק אוטומטית. mutex אינו distributed ownership.
- Rust: הכנת פקודות, חוזה הבקשה, כשירות השואב ואימות לאחר שליחה נמצאים במודולים של `commands`. בצד המפות, קריאת המקור ובחירת המפה נשארו ב־`maps.rs`; רצף פריימים חיים, היטל לתצוגה ועריכות מפה הופרדו. נותר אימות על רובוט פיזי, כולל נהיגה ידנית, עצירת deadman וניווט לנקודה. [ארכיטקטורת Dreame](../apps/dreame/docs/architecture.md), [API](../apps/dreame/docs/api.md), [אימות חומרה](../apps/dreame/docs/verification.md).

### Python ותזמונים (07 ותיקון 6967e0b)

- `shared/python/local_home` הוא מקור משותף; claim, revision, conflict/supersession, manual override, wall window ו-monotonic deadline נשמרים. **החלטה תקפה:** profile edit ב-Lighting משפיע על המופע הבא שנדרש claim. המופע שכבר נתבע מקבל deepcopy של action שנפתרה באותה SQLite transaction כמו receipt/cursor. resolver failure rolls back; אין להשוות פרופיל נוכחי לפרופיל שכבר נתבע. זו החלטה שמחליפה את הכיוון השגוי בשלב 07. schedule revision/deletion/disable עדיין יכולים לבטל. אין שינוי grace/history/schema.
- `CommandAttempt.send` רושם uncertainty אם cancellation לאחר כניסה ל-write boundary. lifecycle helpers מפרידים request cancellation מהשלמת worker; AirCare מגן על command שנשלחה מפני cancellation של HTTP request ומחזיק ownership עד סיום; Climate/Lighting/AirCare משתמשים ב-worker shutdown משותף. Switcher listener כושל מחייב התאוששות מתועדת. stuck transport לא מוגדר בטעות stopped; timeout וסופרווייזר נשארים הכרחיים. אין write retry עיוור, ואין תזמון מקומי כפול ל-Switcher hardware schedule. לשמור safety guards ו-DST policy (Asia/Jerusalem) עד החלטת migration מפורשת.
- ב-AirCare, `run.py` מכין את תהליך השירות, `application.py` מרכיב את יישום ה־HTTP ו-`xiaomi_routes.py` רושם את נתיבי ההצטרפות לחשבון. אותם נתיבים, ולידציה והרשאות משמשים את ההתקנה המקומית ואת הבדיקות.

### Hub, קיצורים, DEV והאתר (08, 10, 15)

- scope typed לפי הרשאה, current app/port availability בלבד, שינוי scope מסיר cards מיד בלי לאפס את כל העץ. preferences נשמרים בפורמט הקיים; event-based localStorage ב-gateway, local cross-port polling עדיין נדרש. drag/drop, long-press, order/size ו-full app links נשמרים.
- הכרטיסים של Lighting, Climate, AirCare ו-Switcher משתמשים ב-`native-shortcut-contract.mts` וב-`native-shortcut.tsx`. ה-relay המקומי מאמת Host, Origin וזהות מכשיר, פונה לנתיבים קבועים ב-loopback ומגביל JSON ל-1 MiB. כרטיס Dreame מציג את הרובוט הנבחר ומפעיל התחלה, השהיה, המשך, עצירה וחזרה לעמדה לפי מצבו. הוא משתמש בהרשאות הקיימות ובמזהה הקבלה המקורי אם התשובה אבדה.
- כרטיס Camera משתמש בנגן MSE הקיים ובחיבור המשויך לזהות הפריסה ולזהות המצלמה באותה תצפית. הוא פותח שידור לפי בקשה, סוגר אותו כשהכרטיס מוסתר ומעביר פקודות כיוון ואיכות לנתיבים המורשים. `live-session.js` משותף לכרטיס ולמסך המצלמות ומנהל מופע נגן אחד, מעקב פריימים, זמני המתנה ושחרור. תצוגת התאימות נפתחת בלחיצה גם כשאין MSE או כשנשמר קיצור ישן. נדרש אימות בשידור פיזי ובמסך מרובה כרטיסים.
- קיצורי המכשירים שנבחרו לבית מציגים את המדידה העיקרית ואת מצב המכשיר בצבעי היישום. כרטיסי מזגן מציגים טמפרטורת יעד ופקדי שינוי, תאורה מציגה פקדים נפרדים לערוצים, ושאר הכרטיסים מציגים חלקיקים, צריכה, סוללה או וידאו לפי סוג המכשיר. הערכים מגיעים מהתצפית על המכשיר והאימות וההרשאות חלים גם על הפקדים המעוצבים.
- פקדי Camera בכרטיס הבית משתמשים בפקודות המתח, הדיבור וההקלטה של Camera ובנגן ההקלטות המשותף. פקד המתח מציג אישור אחרי קריאת מצב. הארכיון מציג הקלטות לפי תאריך בתוך הכרטיס. מתווך Hub המקומי מאמת את זהות הקיצור ומעביר רק את הפעולות המוגדרות. השער משתמש בהרשאות Camera הקיימות. [בדיקות קבלה פיזיות](../apps/camera/VERIFICATION.md#קבלת-מתח-דיבור-הקלטה-וארכיון-בכרטיס-הבית)
- מעטפות AirCare, Climate, Dreame, Lighting ו-Switcher ומסכי השידור וההקלטות של Camera משתמשים בנתיבים יחסיים. השער משמר את המניפסט שלו ואת התאימות לחבילות ותיקות.
- DEV: marker-based Vite plugin דורש marker יחיד, אך Hub/Camera הם HTML מלא עם presentation assets משלהם ולכן לא מעבירים אותם דרך אותו transform. בדיקות בודקות asset יחיד ו-MIME, שבעת הרכיבים כולל manage/recordings. Mock אינו חומרה. [פיתוח](development.md), [DEV qualification](dev-delivery.md).
- Cloud: רשימה סגורה של תשעה קבצים ציבוריים, כולל מדיניות אבטחה ומניפסט. הבנייה מחשבת SHA-256 לכל קובץ ומבודדת את אותם בתים לפני העלאה. כל ניסיון חיבור פותח מסגרת חדשה, והמעטפת מציגה אותה רק אחרי אישור מהמסגרת הפעילה בשער המוגדר. ניתן לפתוח את השער ישירות בלשונית נפרדת. [מדריך אתר](cloud-web.md).
- לחיצה מפורשת במעטפת פותחת את החיבור הראשון לשער. בניסוי הפרדת ההפצה לוח הבית נבנה ונחתם בנפרד. מטמון הניסוי מאמת את הקבצים לפני בחירה אטומית בגרסה ושומר גרסה קודמת לחזרה מבוקרת. שרת התצוגה המקדימה מגיש גרסה שלמה מאותו מקור ומצמיד כל לשונית לגרסתה. הטעינה וההחלפה ב־Connector דורשות הסמכה. [החלטת הפצת UI](web-ui-delivery.md)

### Cluster ו-Tailnet (09, 11)

- לא משנים schema/roles כדי להפעיל pilot. shadow replica, catalog/definitions revisions ו-binding מאומת לפני readiness. local pilot enable/tick/inspect/disable בבעלות אחת, busy tick skipped, shutdown fences וממתין ל-issued dispatch. wall offset jump של 1s פוסל plan; readiness monotonic, coordinator dispatch window הקיים 12s. suppressed UTC minute למשך 120s לאחר receipt/uncertain/lost reply בלי הוכחת אי-ביצוע; זו הגנה מקומית זמנית בלבד, SQL ledger סמכות. worker framing: 4096 bytes, LF/CRLF, UTF-8, reject truncated/extra/oversize, exact UTC including microseconds, retire failed child. maintenance wait/drain monotonic.
- Supabase coordinator claim/begin/finish, node auth/RLS/MFA; רק פיילוט Lighting main-power, ללא auto standalone fallback. אין exactly-once פיזי מובטח, אין הוראה חוזרת אוטומטית אחרי begun/uncertain. אין הרחבת כתיבות למכשירים אחרים לפני 3-PC pilot. [מעבדת Cluster](cluster-lab.md).
- Tailnet: opt-in "remote" listener beside the "local" one (gateways.json format 2, per-listener lifecycle, status and session binding v2; ACME sibling name framed by the site, or machine.ts.net with Tailscale TLS, unframed), exact /32 peers, selected local IPv4/interface, IPv6-only לא נתמך. אין אמון ב-forwarded headers, אין Cloud embedding בצורת tailscale; כתובות peer אינן תחליף ל-Grants וחומת אש. supervisor בודק interface במחזור רגיל 30s, לא attestation של Tailscale. cookie bindings LAN נשמרים; tailnet קשור למתאם. `Configure-Tailnet.bat --replace-gateway` מאמת/מגבה config, לא מנפיק תעודה ולא משנה firewall/ACL. `Configure-Tailnet.bat --publish-certificate` מאמת ומחליף את קובץ התעודה והמפתח בפעולה אטומית; ההנפקה והחידוש יזומים. אין automated certificate renewal, אין simultaneous LAN/tailnet listener, אין multi-host failover. [הגדרה, בדיקה ונסיגה](tailnet.md).

### אחסון, build, הפצה (10, 12 ותיקון timeout)

- Platform מכיל gateway dashboard, לכן שינוי Hub/shared UI מסמן Platform. גם Climate/Dreame מושפעים ממשאבי UI משותפים. כללי affected שמרניים; לא לבטל אותם לשם speed. Build.ps1 משתמש באותו staged gateway bundle שנבדק ולא בונה פעמיים. לא הוכח שיפור זמן מלא; למדוד לפני ביטול קומפילציות אחרות.
- `storage-paths.mts` Windows-portable lexical contract: Unicode נשמר; invalid segment/reserved names/trailing space-dot/overlength/case aliases נדחים. לא sandbox ולא full NTFS collation. `integrity.mjs` reject linked roots/entries, reserved metadata aliases, invalid hash tables/canonical digests; prototype-free inventory, UTF-8 BOM compatibility, readback מלא לאחר seal. לא atomic snapshot מול arbitrary mutation: exclusive private staging נדרש; empty dirs אינן digest entries. protocol/signature/manifest unchanged.
- `backup-index.mts` exact parents, canonical backup.json, discriminated file/dir, bounds לפני extract; encrypted format, magic, scrypt/limits נשמרים. retention סופר verified automatic backups, לא manifests בלבד. corrupt/manual/portable/in-use לא נמחקים; בדיקת hash אינה הוכחת restore. extra I/O רק ב-maintenance. [גיבוי ושחזור](operations.md#גיבוי-שחזור-ואבחון).
- `build-evidence.mjs` שתי inventories/content digests ל-dirty source, clean source stable, release דורש committed clean source. distinct required CI artifact names/IDs; extra diagnostics מותרים. local receipt אינו GitHub cryptographic attestation. אין הקלה ב-required tests או signature checks. עדכון חל רק אחרי שכל החבילות נבנו; rollback לפי signed release ותאימות schema/data, לא לערבב גרסאות המבצעות hardware במקביל.

## 3. רגרסיות ותיקוני תשתית בדיקה — לא לפתוח מחדש

| מזהה | שורש/ממצא | תיקון ומצב הראיות |
|---|---|---|
| `6967e0b` Lighting | freeze-on-claim נשבר בשלב 07. `test_claimed_profile_is_frozen_until_next_occurrence` שוחזר | snapshot בזמן transaction; המקורי ושלוש רגרסיות נוספות עברו אחרי תיקון. |
| `6967e0b` Camera | Edge חיכה ל-frames POST ראשון לפני stop retry; root cause לא מוכח | fixture ממתין AudioContext.resume, cleanup idempotent, diagnostics focus/visibility/state/commands בלי sample bytes. Chromium נחסם לפני בדיקה. אין לשנות מוצר על בסיס timeout בלבד. |
| `0211767` Platform | CI 152/153, זיהוי test חסר מול inventory; ציפייה ישנה לגבי Platform | לתקן test expected set ולא לבטל invalidation. PowerShell לא רץ בסביבה ההיסטורית. |
| `0211767` AirCare | selector `.operation-toast` מצא warning ו-pending; refresh שגוי כ-stale | refreshing distinct, scope reset, warning אמיתי נשמר. שתי רגרסיות core שוחזרו; הלוג אינו שולל נתק אמיתי באותו run. |
| `5958b9d` (שלב 10) | 44 Python pass; `Route is already handled` ב-browser test | ASGI test-only `browser_faults.py`, bounded gates/per-device fault, fake uncertain command ללא dispatch, finally release. 4 tests עברו; היסטוריית אזהרה נשמרת עד אישור. |
| `6d224bf` DEV | marker plugin הוחל בטעות על HTML מלא; HTTP 500 Hub/Camera/manager | הפרדת owner, marker strict נשמר; actual templates שיחזרו. Vite integration דורש CI. |
| `6d224bf` Edge | בדיקה עצמאית 50 pictures/3 audio signals בוטלה ב-25s; לא מנוע HomeHub | deadline קיים 17s לכל async phase, cleanup/phase diagnostics, סדרתיות שתי קבוצות Edge. 25s, 50 pictures ודיוק pulse נשמרו. root cause לא הוכח, browser attempt נחסם. |
| 10.12 local update | Vite הסתיים; 187/188 Platform עברו, 1 cancelled ב-60.466s, 0 assertion failures | `tests/updater-source.test.mjs`, 27 PowerShell processes → 2 batches, 27 cases, full expected sets, fixture cleanup/clean Git, START/RESULT trace, child 45s/total 60s. production selector unchanged. Windows rerun נדרש; `MODULE_TYPELESS_PACKAGE_JSON` אינו הסיבה. |
| `7239484` mixed dashboard | Platform 192/192; media/device browser 42/42; display 20 pass, failed subtest + parent. `display-stability.test.mjs:389` timeout 30s waiting for five iframe heights after native migration. Source of failing test, renderer, contracts, fixtures and CSS identical in 7239484 and 1d5d49c archives. | Test uses real DEV identities for four native cards and two synthetic frames. Native reads/writes through Hub relay, verified power off/on and readback, no dispatch on reorder or reload. Real non-overlap plus controlled content minimum heights for packing scenario; preserves hold/cancel/drag/keyboard/mobile checks, timeout unchanged. New HTTP regression for all four apps required in release evidence. 75 focused Node tests pass (Linux/Node 22.16.0); Vite missing prevents Edge execution. Product code unchanged; rerun CI required. |

## 4. ראיות היסטוריות מרוכזות (לא תוצאות הגרסה הנוכחית)

| מסירה | תכולה עיקרית | תוצאה מדווחת במסמך המקורי |
|---|---|---|
| 01 | Gateway lifetime, WS handshake, registry case | 82 pass, 0 fail/skip; 2 תרחישי HTTPS לפני/אחרי |
| 02 | supervisor registry, RPC wire, uncertain outcome | 162 pass / 166, 3 Windows skip, 1 Go download fail; 11 בדיקות חדשות; supervisor smoke |
| 03 | catalogue/event/leases | 206 pass, 0 fail/skip; 10 חדשות |
| 04 | archive media lifecycle, window/stream | 223 pass, 0 fail/skip; 10 חדשות |
| 05 | timeline + ownership cleanup | 232 pass, 0 fail/skip; typechecks; ללא React parity |
| 06 | Dreame decoders + map repository | 20 contract pass + 232 camera/DEV pass; TS partial, Rust/React build לא נבדקו |
| 07 | Python lifecycle/scheduler | 87 pass; 14 חדשות; import placeholders לחלק מהתלויות; profile behavior תוקן בהמשך |
| 6967e0b | Lighting freeze + Camera fixture | 90 pass (24 shared, 29 Climate, 4 Lighting, 4 plan, 29 Camera); exact Lighting regression pass; Edge לא נבדק |
| 08 | portal lifecycle, polling, shortcuts | 293 pass; 15 חדשות, Strict; React build לא נבדק |
| 0211767 | affected + refreshing | 62 pass ממוקד; Platform 136/154, 17 skip, 1 Go download fail; 2 core regressions |
| 09 | pilot plan, lifecycle/wire | 114/116 pass, 2 DPAPI skip; 12 חדשות, 8 before/after |
| 10 | AirCare fixture + build + site | 332/343 Node pass, 11 skip; 4 Python pass; full Vite/Edge לא נבדקו |
| 6d224bf | DEV marker + Edge fixture | 296 portable pass (71+225); Vite/Edge full not run |
| 11 | Tailnet trust boundary | 377/393 pass, 16 skip; 42 Gateway, 8 חדשות; 3 before/after; live Auth/Tailnet לא הוסמכו |
| 12 | seal, retention, evidence | 411/429 pass, 17 skip, 1 Go download fail; 9 חדשות + 1 expanded, 7 before/after |
| 13 | camera inventory/layout | 311 pass, 14 חדשות, 3 before/after; server fixture & FFmpeg, Strict |
| 14 | archive contracts/export | 322 pass, 11 חדשות; widget before/after, Strict |
| local timeout | PowerShell batching | 33 pass, 11 Windows skip; הבדיקה המדויקת לא הורצה ב-Windows |
| 15 | 4 native cards + Rust journal | 85 Node pass, 4 חדשות; 4 Rust tests נכתבו אך לא הורצו, no full React/Edge |

כל מספר בטבלה מתייחס להיקף ההרצה המפורט במסמך ההיסטורי שלו. סביבת בדיקה מבודדת/fixture אינה חומרה פיזית; Git snapshot סינתטי אינו commit אמיתי. חסימות registry/Vite/Go, היעדר PowerShell/rustc וחסימת browser navigation הן מגבלות סביבתיות, לא PASS. דוחות CI המצויים ב-GitHub וראיות חבילה הן הסמכות לגרסה חדשה, לא טבלה זו.

## 5. הסמכה וחזרה לאחור

- להשתמש ב-`scripts/Test.ps1`, `scripts/test-suites.json`, `.github/workflows/windows-quality.yml`, `.github/workflows/windows-candidate.yml` וב-[מטריצת הקבלה](acceptance.md). לא לבטל שמות בדיקות נדרשים או להגדיל timeout ללא אבחון. local update regression: `node --test --test-name-pattern="changed updates compare committed source with each installed build" tests/updater-source.test.mjs` ב-Node המוצמד על Windows.
- השערים הגדולים הפתוחים: Camera React/media parity & Go; Dreame Rust/geometry & real robot; native 6 cards ו-base-paths; Python service boundaries; real three-PC Lighting pilot והרחבה; single-node Tailnet, renewal ומעבר host; חתימת הפצה, restore ו-soak. הפירוט בתכנית ההשלמה. השאירו כל יכולת בלתי מוסמכת כבויה או מוגבלת במפורש.
- כל שינוי נמסר כיחידה קוהרנטית, עם rollback לפי commit וחבילה קודמת מאומתת, גיבוי תואם ו-recovery של המצב. השינויים המתועדים בסדרת הרפקטור לא הוסיפו migration לסכמות הייצור; שינוי עתידי מחייב schema gate ותרגיל rollback משלו. אין להפעיל release ישן וחדש מול אותה חומרה ללא בעלות מוסמכת.

## 6. מדיניות תחזוקת התיעוד

לעדכן מסמך זה לפי תחום, לא ליצור `refactor-phase-16.md` או מסמך CI לכל תיקון. מידע תפעולי ייכנס למדריך הקיים המתאים, חוזה ל-API/architecture, תרחישי קבלה ל-acceptance, תוצאות היסטוריות עם build ID ל-verification או לדוח CI מקושר. ראיות מפורטות נשמרות כ-artifacts או בהיסטוריית Git. משימה עתידית לא תסומן PASS בלי ראיה. לפני מחיקת המסמכים הישנים יש לוודא שהם שמורים ב-Git או בארכיון המקור, ושאין הפניה חיצונית חדשה אליהם. קובץ ZIP אינו מחיקת קבצים; להשתמש ברשימה המדויקת שבתכנית ההשלמה. אין למחוק מדריכי שימוש, דוחות חומרה בעלי ראיה ייחודית, licenses, upstream attribution או locks.
