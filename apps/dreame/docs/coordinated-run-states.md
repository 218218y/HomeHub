# מצבי ריצה מתואמת של L20

המסמך מתאר את החוזה שבין מסד הנתונים, המתאם (`platform/cluster/dreame-history-run.mts`) ומנוע ה־Rust.
ההחלטה איזה מעבר מגיע עכשיו היא פונקציה טהורה, `nextAction` ב־`dreame-run-decision.mts`; שאר קובצי
`dreame-run-*` מבצעים אותה.
כל שינוי באחד משלושתם חייב לשמור על הטבלאות כאן. הבדיקות שמחזיקות אותן נמצאות ב־
`tests/cluster/dreame-run-decision.test.mjs`, ב־`tests/cluster/dreame-history-run.test.mjs`, ב־`tests/cluster/dreame-*.sql` ובבדיקות `exclusion_run` של המנוע.

## מי מחליט מה

| שאלה | מקור האמת |
|---|---|
| מי רשאי לפעול עכשיו | מסד הנתונים: `owner`, `epoch`, `version`, `leaseUntil` |
| האם מותר לשלוח תנועה לשלב | מסד הנתונים מנפיק `permit` ב־`begin`; המנוע שולח רק עם grant בתוקף לאותו `run/epoch/stage/permit` |
| לאיזה שואב פיזי | הוכחת זהות מכשיר שנשמרה בתוכנית המוצפנת, נבדקת מול המנוע |
| האם המפה שונתה זמנית ואיך משחזרים | snapshot מוצפן שנשמר **לפני** הכתיבה הפיזית |
| האם שלב הסתיים | היסטוריית ניקוי של השואב, מאומתת על ידי המנוע. ACK ומפת תצוגה אינם הוכחה |

## שלבי פעולה פיזית

| שלב | משמעות | מה מותר אחריו |
|---|---|---|
| admission | ניתן `permit`, שום דבר לא נשלח | לשמור snapshot; בתום הזמן `abandon` |
| dispatch | כוונת השליחה נשמרה, ייתכן שהפקודה יצאה | לצפות בלבד. אין שליחה חוזרת |
| accepted | השואב ענה לפקודה | לצפות בלבד. תשובה אינה השלמה |
| verified | השלב נראה בהיסטוריית השואב | לרשום `observedEnd`, ואז שחזור מפה |
| interrupted | ה־lease פג או שהמנוע הוחלף באמצע | `review`; ממשיכים רק מתוך ראיה שמורה |
| unknown | אין ראיה לכאן או לכאן | נשאר ב־`review` עד ראיה או ביטול של אדם |
| cleanup | השלב נסגר והמפה עדיין זמנית | שחזור עם `cleanupPermit` קצר; התנגשות במפה עוצרת ל־review. באזור של קיצור מקורי ההיתר מתבקש רק אחרי ש־`run-readiness` מדווח `endedShortcut` לאותה ריצה, כי היתר בתוקף דוחה את אימות העצירה (`mapRestorePending`) |
| complete | כל השלבים אומתו והמפה שוחזרה | שום פעולה של הריצה הזו אינה תקפה יותר |

## מעברי מצב בשורת הריצה

| ממצב | אירוע | למצב | מי רשאי | תנאי |
|---|---|---|---|---|
| — | `prepare*` | `ready` | controller או executor | אין ריצה פעילה לשואב |
| `ready` | `begin` | `dispatching` | ה־owner | lease בתוקף, לא מושהה, השלב הקודם מאומת, אותו שואב |
| `ready` | `release` | `ready` | ה־owner | גבול שלב והמחשב המועדף חזר |
| `ready` | `cancel` | `cancelled` | כל מחשב מאושר | שום שלב לא באוויר |
| `dispatching` | `checkpoint` | `dispatching` | ה־owner | snapshot תואם ל־`permit` |
| `dispatching` | `witness` + `confirm` | `ready` או `complete` | ה־dispatcher, ואז ה־owner | היסטוריה מאומתת |
| `dispatching` | `claim` אחרי פקיעה | `review` | המועמד | `epoch` עולה; המבצע הישן מגודר |
| `dispatching` | `abandon` | `review` | ה־owner | חלון התצפית נגמר |
| `dispatching`, `review` | `cancel` | `cancel_review` | כל מחשב מאושר | הביטול דביק |
| `review` | `requeue_unstarted` | `ready` | ה־owner | אין snapshot, כלומר שום כתיבה פיזית לא הותרה |
| `cancel_review` | `requeue_unstarted` | `cancelled` | ה־owner | אותו תנאי; הביטול כבר נרשם |
| `review` | `cleanup` + `cleanup_done` | `ready` או `complete` | ה־owner | `observedEnd` מאומת והמפה שוחזרה |
| `review` | `confirm_hold` | `review` עם `mapHeld` | ה־owner | המפה מסווגת כ־temporary |
| `cancel_review` | `cleanup` + `cleanup_done` | `cancelled` | ה־owner | המפה שוחזרה; Stop פיזי, אם נדרש, אומת קודם |

## כללים שאינם מעברים

- קריאה של מצב לעולם אינה ממתינה ל־lease.
- החלפת השואב המוצג בממשק אינה מסיימת ריצה ואינה מעבירה אותה.
- מחשב מועדף שחוזר באמצע שלב אינו לוקח אותו. הוא מקבל את הריצה בגבול השלב הבא.
- תשובה שאבדה אחרי commit במסד נפתרת בקריאה חוזרת של אותו מזהה. תשובה שאבדה מהשואב נשארת `unknown`.
- `classify` שמחזיר `conflict` פירושו שהמפה שונתה מחוץ ל־HomeHub. אין כתיבה אוטומטית מעליה.

## החזקה שנוצרה לקיצור מקורי

תוכנית ההחזקה (`format: 4`) יכולה לשאת `release: true`. החזקה כזו מתירה גם `startNativeShortcut` (בנוסף לפקודות שהחזקה מתירה ממילא), בתנאי שהמנוע מאמת את המפה והקומה לפני כל שליחה, והיא היחידה שהמנוע משחרר מעצמו. השחרור הוא `removeMapHold` רגיל שהמנוע במחשב המבצע מגיש, ולכן עובר את אותם מעברים ואותו שחזור מאומת; ראו [native-shortcuts.md](native-shortcuts.md) לתנאים. תוכנית בלי הסימון זהה לקודמת בכל בית.
