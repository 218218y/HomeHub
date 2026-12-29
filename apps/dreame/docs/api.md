# API מקומי v1

נקודת כניסה `http://127.0.0.1:38731/api/v1`. כל התשובות בפורמט JSON, פרט לזרם האירועים. סכמת נתוני הממשק ב־`packages/api-contracts/index.ts`.

| שיטה ונתיב | קלט ותוצאה |
|---|---|
| `GET /health` בשורש האתר | מזהה שירות, גרסת מנוע, גרסת API, מזהה תהליך Windows, `supervised` ו־`localReady`. כשמצב המנוע נפגע התשובה היא 503 עם `fault`: ‏`lockPoisoned` או `workerFailed`, והמנוע נסגר בצורה מסודרת בקוד יציאה שונה מאפס |
| `GET /session` | יוצר עוגיית דפדפן ומחזיר `csrf`, `snapshot`, `devices`, `engineVersion`, `apiVersion`, `deviceRouting` ו־`defaultDevice` (`{id,conflict}`: שואב ברירת המחדל לבית או `null`, ו־`conflict` כשמחשב אחר שינה אותו לפני שהבחירה של המחשב הזה התקבלה). קיצור בדף הבית מעביר `homeShortcut` כמזהה השואב ומקבל את המצב מהמנוע שכבר נטען |
| `POST /login` | `{email,password,region}`, אזור ריק לזיהוי אוטומטי. מחזיר רשימת שואבים |
| `POST /device` | `{id}` מתוך רשימת השואבים. מעדכן את השואב שהמנוע במחשב הזה בוחר ומחזיר מצב חיבור. `viewOnly:true` פותח את השואב לתצוגה בכרטיסייה בלי לשנות את בחירת המנוע |
| `POST /default-device` | `{id,expected}`: `id` מתוך רשימת השואבים או `null` לביטול, ו־`expected` הוא ברירת המחדל שהדף הציג. מחזיר `{id,conflict}`. ברירת מחדל שהשתנתה בינתיים או חשבון עסוק מחזירים 409, ושואב שאינו ברשימה מחזיר 404. הבחירה נשמרת ב־`default-device.json`, ו־Platform מסנכרן אותה בין מחשבי הבית דרך `default-device-cloud.json`. שום דבר לא נשלח לשואב והשואב המוצג לא מוחלף |
| `POST /logout` | `{}`. מנתק את העובד ומוחק את הרשאת החידוש |
| `GET /events` | SSE. מצב ראשוני ועדכונים כשהמצב משתנה, עם אירוע `heartbeat` בשם כל 12 שניות |
| `GET /maps/{id}?deviceId=…&revision=…` | גאומטריה של מפה שמורה, עם `deviceId`, `id` ו־`revision`. שני פרמטרי הזהות נדרשים. אי התאמה לשואב הנבחר או לגרסת המפה מחזירה 409. מפה חסרה בשואב הנבחר מחזירה 404 |
| `GET /maps/{id}/profiles?deviceId=…&revision=…` | פרופילי ניקיון שדווחו במפה הפעילה, טווח מים או רטיבות וגרסת הפרופילים |
| `POST /devices/{device}/map-refresh` | מבקש קריאה מלאה של המפה ומחזיר `{status,floor}`. `confirmed` מאשר את הקומה הפעילה. `unconfirmed` מציין שקריאת המפות לא זיהתה קומה פעילה, ו־`unavailable` מציין שלא התקבלה קריאה תקינה בזמן. הרענון יכול לאמת גאומטריה גם בזמן שמסלול הניקיון ממתין לעדכון. |
| `POST /devices/{device}/attention/{notice}/acknowledge` | מאשר התראה של השואב במופע HomeHub הזה ומחזיר `{acknowledged:true}`. הבקשה מסירה את ההתראה מהתצוגה ואינה משנה את מצב השואב. |
| `GET/POST /devices/{device}/maps/{id}/view` | קריאה או שמירה של `zoom`, `rotation`, `offset` וחותמת עריכה `changedAt` במיקרו־שניות. קריאה בהיעדר העדפה מחזירה `null`. שינוי מיושן מחזיר 409 ואת התצוגה העדכנית |
| `GET/POST /devices/{device}/maps/{id}/shortcuts` | רשימת קיצורים מקומית לפי שואב ומפה. כתיבה באמצעות `{kind:"save",shortcut}`, ייבוא באמצעות `{kind:"import",shortcut}`, ומחיקה באמצעות `{kind:"remove",id}` |
| `GET /devices/{device}/native-shortcuts` | רשימת קיצורי Dreame מקוריים של השואב הפעיל, כולל שם ומצב מדווח. |
| `GET /devices/{device}/native-shortcuts/{id}` | פרטי הקיצור, שיוך מפה, גרסת תוכן ושלבים בסדר המדווח ויכולת הפעלה ב־`startSupported`. תחום לא מוכר מחזיר שלבים לא מפוענחים. ראו [קיצורים מקוריים](native-shortcuts.md). |
| `POST /devices/{device}/native-shortcuts` | עורך חדרים מוסמך: `operation: create/content/rename/reconcile`. יצירה דורשת `catalogueRevision`, שם ומפה; עריכה דורשת `id`, `revision`, `mapId`, `mapRevision`; תוכן הוא `stages` עם `rooms` מטיפוס משימה ומזהה `source` אופציונלי לשימור שלב מקור. תשובה `{status:"verified"/"pending",id}`. קריאה חוזרת ללא כתיבה באמצעות `reconcile`. |
| `GET/POST /devices/{device}/shortcut-aliases` | כינויים ואייקונים פרטיים לקיצורי Dreame. GET מחזיר `id`, `name` (שם הקיצור בשואב בזמן השמירה), `alias` (ריק כשנבחרו רק אייקונים) ו־`marks`. POST מקבל `id`, `name`, `alias` (עד 40 תווים או `null`) ו־`marks` (`mode` ו־`passes` 1–3, כל מצב לכל היותר פעם אחת) ומחזיר את הרשימה; בלי כינוי ובלי אייקונים הרשומה נמחקת. הנתונים נשמרים בתיקיית הנתונים של המחשב הזה בלבד; שום דבר לא נשלח לשואב. |
| `GET/POST /devices/{device}/maps/{id}/exclusion-plans` | קריאה מחזירה עד 12 קיצורי ניקוי למכשיר ולקומה הפעילים. POST `preview`, `save`, `remove` מחזיר תצוגה (`null` במחיקה) ורשימת קיצורים. `save` מקבל גם `sweepPasses` ו־`settings` עבור עוצמת שאיבה, מסלול, מים או רטיבות. ראה `exclusion-cleaning.md`. |
| `GET/POST /devices/{device}/maps/{id}/exclusion-run` | GET מחזיר `phase`, `restriction`, `levelOverrides:true`, `shortcutRunOverrides:true`, `shortcutSweepRoute:true` ובעלות `floor/plan`. POST עם `{id,action:"start",passes?,suction?,route?,water?,wetness?,sweepPasses?,sweepRoute?,expected?}` מפעיל רצף; מים/רטיבות חלופיים, sweepPasses מותר רק לרצף שאיבה ושטיפה (1–2), passes שולט בשלב האחרון. השדות החדשים דורשים expected עם הגדרת הקיצור המקורית. כל השינויים חלים רק על הריצה הזאת ואינם נכתבים לקיצור השמור; `apply`/`remove` מחילים ומסירים החרגה ידנית בבעלות הקיצור. אימות סיום ושחזור הגבלות מבוצעים בשירות. |
| `GET /history` | עד 40 רשומות מהשואב. תאריך התחלה בשניות Unix |
| `GET /history/{id}/map` | המפה והמסלול לפי מזהה הרשומה. מחזיר `null` כשלא נשמרה מפה |
| `GET /schedules` | קורא `supported`, `items`, `revision`, `blocked` ו־`roomCreationSettings:true` במנוע שמכיר יצירה עם הגדרות עצמאיות, אם השואב מדווח על תמיכה |
| `POST /schedules` | מחזיר 428. כתיבה משתמשת בפקודת `schedule` עם גרסת רשימה תחת `POST /commands` |
| `GET /obstacles` ו־`GET /obstacles/{id}/photo` | תמונות מכשולים וחיות מחמד שכבר הועלו מהשואב. ההפניה למקור ומפתח הפענוח נשארים בשירות המקומי |
| `GET /diagnostics` | דגם, קושחה, יכולות, קוד תקלה גולמי, תקלות פעילות וחיווי חיבור, ללא מזהי חשבון או נתיבי מפות |
| `GET /diagnostics/camera` | מידע מצונזר על ספק שזוהה, קודי תשובה, סוגי ערכים ותוצאת הקריאה מהשואב והמטמון |
| `GET /diagnostics/hardware` | דגימה ישירה של מצב, סוללה, שאיבה, מסלול ורטיבות, כולל זמן הקריאה, דגם וקושחה |
| `POST /commands` | `{id,deviceId,issuedAt,command}`. מזהה פקודה ושואב, זמן יצירה במילישניות Unix ופקודה מטיפוס `Command`. שואב שכבר אינו פעיל מחזיר 409 |
| `GET /commands` | עד 40 קבלות מהיומן עבור השואב הפעיל, לפי זמן יורד, לפעולות הממתינות לאימות |
| `GET /commands/{id}` | קבלה עם `id`, `deviceId`, `status`, `kind`, `issuedAt` ו־`reviewed`. אם בדיקה חוזרת נתמכת, `observation` יכול להיות `matches`, `differs` או `unavailable`. תוצאת הפקודה המקורית נשמרת |

ב־`snapshot` של שואב שנטען, `runtimeGeneration` מזהה את מופע המנוע בחשבון הנוכחי. לקוחות שמעבירים `runtimeDevice` ו־`runtimeGeneration` מקבלים זרם אירועים וגישה לנתיבי השואב המבוקש גם כשברירת המחדל השתנתה. יש לקבוע את שני הערכים לפי התצוגה בזמן יצירת הבקשה, ולשמור אותם גם לחיפוש קבלה לאחר אובדן תשובה. דור ישן מחזיר 409 עם `reason: "staleGeneration"`. אי התאמה למזהה מחזירה 409 עם `reason: "deviceMismatch"` לפני תפיסת שער הפקודות. לקוחות ותיקים ללא הפרמטרים שומרים על ניתוב ברירת המחדל. נתיבי מפות עם `deviceId` ונתיבים שמכילים מזהה שואב נבדקים מול המנוע השייך לו.
| `POST /commands/{id}` | `{}` לסימון בדיקה ידנית. `{scheduleRevision}` מאשר שימוש ברשימה שנבדקה כבסיס לכתיבה עתידית, בתנאי שקריאה נוספת מחזירה את אותה גרסה |

לנתיבי API מלבד `/session` נדרשת עוגיית השירות. בדיקת `/health` זמינה דרך כתובת השירות המקומית. בקשות POST דורשות Origin מדויק, Content-Type מסוג JSON וכותרת `X-Dreame-CSRF`. `verified` מציין קריאה חוזרת תואמת, `accepted` אישור מפורש מהשואב, `submitted` שליחה בלי אישור זמין, `unknown` תוצאה בלתי ודאית, `partial` שלב ביניים שבוצע ופעולה שלא הושלמה, `stopUnconfirmed` עצירה ללא אימות, ו־`settingsChanged` שינוי נלווה שנצפה לאחר עדכון המסלול. קבלה עשויה להחזיר גם `preparing`, `pending`, `notDispatched` או `rejected`. קודים נפוצים הם 403 לבקשה אסורה, 408 לתוקף שפג, 409 להתנגשות, 422 לפקודה שנדחתה ו־503 כשאין חיבור זמין.

אותו UUID מתקבל פעם אחת לביצוע. אחרי אובדן תשובה או הפעלה מחדש יש לקרוא את הקבלה לפי UUID. המנוע מתעד על הדיסק את שלב השידור לפני פנייה לענן. מזהי הפעולות נשמרים לשבעה ימים, בלי גוף הפקודה. פקודת התחלת ניקיון, חדרים, אזור והמשך תקפה ל־15 שניות, עצירה ל־20 שניות ויתר הפקודות ל־25 שניות. המנוע ממיר את יתרת הזמן לדדליין מונוטוני ובודק אותו לפני כל שידור.

פקודת תזמון היא `{kind:"schedule",revision,change}`. `change` הוא `{kind:"add",draft}`, `{kind:"toggle",id,enabled}`, `{kind:"editTiming",id,time,days}` או `{kind:"delete",id}`. עריכת תזמון דורשת `timingEditable:true` בתצפית הרשימה. `time` בפורמט HH:MM, `days` הוא מערך שבעה ערכים בוליאניים החל מיום שני; בחזרה שבועית נדרש יום אחד לפחות בשינוי ימים. בתזמון חד־פעמי מסכת הימים נשמרת. העריכה אינה משנה את סוג החזרה, המצב הפעיל, החדרים, העוצמות או שדות הקושחה האחרים. ביצירה `draft.mapRevision` מציין את גרסת המפה של `draft.floor`. המנוע בודק את הגרסאות מול השואב, כותב פעם אחת ומאמת את כל הרשימה בקריאה חוזרת. אם הרשימה השתנתה יש לרענן ולבחור מחדש. לפרוטוקול הענן אין כתיבה מותנית אטומית. תזמון זהה בחדרים ובהגדרות נדחה ככפילות, כולל כשהרשומה הקיימת מושבתת.

יצירת תזמון עם הגדרות עצמאיות: `draft.roomTasks` אופציונלי, באותו מבנה של `tasks` לעריכה. הוא כולל את כל `draft.rooms` באותו סדר, ללא כפילות (מזהי 1–63 במסלול זה). השדות האחידים נשארים תקינים ותואמים לגרסאות קודמות; בהיעדר `roomTasks` המנוע משתמש בהם לכל החדרים. ממשק חדש שולח את השדה רק לאחר `roomCreationSettings:true`. אימות המפה הפעילה, גרסת הרשימה, כתיבה אחת וקריאה חוזרת נותרו ללא שינוי. הסדר נשמר בפרוטוקול אך סדר התנועה בפועל תלוי בקושחה.

עריכת הגדרות חדרים: `change: {kind:"editRooms",id,tasks}`. `tasks` כולל את כל החדרים הקיימים באותו סדר, עם `room`, `passes` (1–3), `suction` (0–3), `mode` (0–2), `wetness` (1–32). `roomTasks` מוחזר רק לרשומה בפורמט חדרים מוכר עם ערכים תקינים. העריכה דורשת קריאה טרייה של תמיכת הרטיבות, אותה גרסת רשימה, ומשמרת את כל יתר הרשומות, הזמן, הימים, סדר החדרים והביטים הלא מפוענחים. אין שינוי שיוך חדרים או מפה. הכתיבה ניסיונית ודורשת אימות חומרה.

פעולות `rooms` ו־`zone` כוללות מזהה קומה ו־`revision` מהגאומטריה המוצגת. חדרים נשלחים כמזהים מסודרים. קואורדינטות של אזור הן `[minX,minY,maxX,maxY]` במילימטרים, בצירי העולם של הרובוט. קואורדינטות התצוגה מומרות בעזרת הטרנספורמציה ההפוכה לפני השליחה.

סדר החדרים: שואב ששומר סדר במפה (`cleanareaorder`) מנקה לפיו, גם אם הפקודה מונה סדר אחר. לכן `rooms` כותבת תחילה את הסדר שנבחר (6:2), קוראת אותו חזרה ואז מתחילה. החדרים שנבחרו מתחלפים רק ביניהם, ושאר החדרים נשארים במקומם. כשהסדר כבר מתאים לא נכתב דבר. סדר שהשואב לא אישר אינו מונע את הניקיון, והתשובה היא `roomOrderUnconfirmed`. במפה בלי סדר שמור השואב בוחר את הסדר בעצמו: לא נכתב דבר, `rooms[].order` חסר, והדף מסמן את החדרים שנבחרו בלי מספרים. `revision` של המפה אינו תלוי בסדר.

`resume` ממשיכה רק עבודה שהשואב מדווח עליה כמושהית: ניקיון של כל הבית, חדרים או אזור (עם אימות שאותו סוג ניקיון ממשיך), חזרה לשטיפת המגבים, ריקון או עגינה. כשאין עבודה כזאת הפקודה נדחית ולא משודר דבר, כי פקודת ההתחלה הייתה פותחת ניקיון של כל הבית.

בפקודת `zone` אפשר לשלוח מלבן יחיד בפורמט הוותיק `zone: [x0,y0,x1,y1]`, או `zones: [[x0,y0,x1,y1], ...]` עם 1–4 מלבנים. אין לשלוח את שני השדות יחד. המגבלה 4 היא מגבלת יישום שמרנית ולא מגבלת קושחה מאומתת. כל המלבנים נבדקים מול אותה מפה פעילה, לרבות ממדים, רצפה, גבולות וכפילויות לאחר עיגול למילימטרים. פקודה עם אזור לא תקין נדחית בשלמותה לפני שידור פקודת הניקוי. המנוע בונה פקודת אזורים אחת באמצעות `dreame_model::commands::clean_zones`; ההגדרות ומספר המעברים זהים לכל המלבנים. קבלת `verified` מאמתת מצב ניקיון, לא כיסוי פיזי של כל המלבנים. אין לפרש קבלה כהוכחה לסיום העבודה.

לעדכון יש לבנות מחדש את הממשק ואת DreameBridge יחד. ממשק חדש ממשיך לשלוח `zone` יחיד בפורמט הקודם כאשר נבחר רק מלבן אחד; ריבוי אזורים דורש גשר מעודכן.

כתיבת תזמון קודמת שתוצאתה חסרה חוסמת כתיבות תזמון נוספות עם 423 עד שהרשימה תואמת לתוצאה הצפויה או שהמשתמש מאשר את הגרסה הנוכחית לאחר בדיקה. החסימה נשמרת לאחר אתחול. זיהוי התאמה מאוחר משחרר את החסימה ושומר על הסטטוס המקורי של הפקודה.

`stop` מותר גם במצב `stale` כאשר ידוע השואב הפעיל ועדיין קיים נתיב הפקודות. הוא מבטל קריאות הכנה ואימות של פקודה אחרת. כתיבה שכבר שודרה מקבלת זמן קצוב לפני שהעצירה מקבלת את הנעילה. בזמן ייבוש מגבים, המנוע שולח את פקודת הפסקת הייבוש. `stopWash` משהה את השטיפה ומשאיר אפשרות להמשיך אותה עם `wash`.

`jobControl` בתמונת המצב אומר מה אפשר לעשות עכשיו עם העבודה: `pause`, `resume` או `null`. הוא נקבע לכל אורך המשימה: על הרצפה, בדרך לתחנה, בזמן שטיפת מגבים או ריקון אבק, וגם כשהשואב נרדם או נטען באמצע משימה. שטיפת מגבים ניתנת להשהיה גם כשהשואב אינו מדווח משימה, למשל בין שני שלבים. `pause` ו־`resume` נבדקים מול אותו כלל לאחר קריאה חדשה מהשואב: בזמן שטיפה `pause` משהה את השטיפה, ובכל מצב אחר נשלחת השהיית השואב. בתקלה ובניקוז מים השדה הוא `null`. פעולות החלפה יכולות לכלול `interrupt: true` לצד `command` אחרי אישור המשתמש. `stopUnconfirmed` משאיר את הפעולה החלופית ללא שידור.

פעולות `wash` ו־`empty` אינן פעולות החלפה: `interrupt: true` נדחה עבורן. במהלך ניקיון, הן מוצגות רק אם המכשיר מדווח על משימת ניקוי מוכרת ותנאי תחנה ואביזרים מתאימים. לפני השידור נערכת קריאה ישירה חדשה. המנוע שולח את פקודת התחנה בלבד (ללא `stop`, `dock` או `start` מלאכותיים). אישור הפקודה אינו הוכחה שהמשימה המשיכה בפועל; יש לאמת את המשך המשימה במכשיר. אם התנאים אינם ידועים, הפעולה אינה מוצגת כזמינה בזמן ניקיון.

בערוץ המצב `faults` מכיל את התקלות הפעילות. `code` הוא המספר שהשואב דיווח עליו ו־`meaning` הוא קוד המשמעות לפי הדגם, לרבות קושחות ישנות שבהן אותו מספר מתאר בעיה אחרת. תזכורת להסרת המגבים בתחנת שטיפה אוטומטית מסוננת מתצוגת התקלות.

`attention` מכיל התראות חשובות שטרם אושרו או אומתו כפתורות. ההתראות נשמרות לפי שואב בתיקיית הנתונים של המופע. `dockingInterrupted` עשויה להופיע כשהשואב דיווח השהיית עגינה או כשהחזרה לתחנה נקטעה, גם בלי קוד תקלה. הצלחת העגינה מאומתת לפי דיווח השואב על טעינה או על טעינה שהושלמה.

במפה החיה `activeRooms` מכיל את סדר החדרים מהשואב ו־`coverage.sweep` ו־`coverage.mop` מכילים נתיבי SVG מופרדים לפי סוג הפעולה שהשואב דיווח. מקטע משולב נכלל בשני הנתיבים. בעת פתיחת מפה באמצע ניקיון, המנוע משתמש בתמונת מצב מלאה ומחבר אליה עדכונים לפי מספר המסגרת. גם מפת ניקיון מההיסטוריה כוללת את שני הנתיבים כשקיים מסלול שמור.

`liveDock` מכיל מיקום תחנה מדיווח ישיר, תחום לפי `id` ו־`revision`, עם חותמת `observedAt`. מיקום התחנה משמש לתצוגה. פקודות חדרים, אזורים ושינוי מפה ממשיכות להיבדק מול הקומה והגאומטריה השמורות והמאומתות.

`snapshot.activeMapSource` מתעד אם `activeMap` זוהה מתמונה חיה (`liveFrame`) או מרשימת מפות עדכנית שנקראה ישירות מהשואב במנוחה (`savedCatalogue`). חלק מהשואבים מחזירים את תמונת היסטוריית הניקוי גם אחרי בקשת תמונה מלאה. במקרה כזה המנוע דורש מזהה קומה מפורש מהרשימה המקורית ואימות מנוחה. התמונה ההיסטורית אינה משמשת למסלול נוכחי, למיקום השואב או לפרופילי חדרים. הגבלות מותנות גם באימות המפה והגבלותיה לפני כל שינוי. כל עוד תוכנית רצה, גם במנוחה שבין שני שלבים, קריאה בלי זיהוי קומה אינה מחליפה את הקומה שכבר זוהתה, ותמונה חיה בלי קווי ניקיון אינה מוחקת את הקווים שכבר צוירו. רק דיווח של השואב על קומה אחרת מחליף אותם.

`snapshot.navigationMap` הוא מזהה קומה שהמנוע זיהה לצורך `goTo` בלבד, או `null` כאשר הזיהוי אינו מספיק. הוא נפרד מ־`activeMap`: אם ברשימת המפות המקורית קיימת מפה אחת בלבד ואין מזהה פעיל סותר, ניתן לבחור יעד גם ללא מיקום חי. לפני השידור המנוע קורא מחדש את הרשימה ואת גרסת המפה ובודק תנאי תנועה ומגבלות. עריכת מפה וניקיון לפי חדרים אינם משתמשים בהקלה זו. כפתור הבית בחלון הנהיגה משתמש בפקודת `dock` הקיימת ואינו עוקף חסימות תנועה.

פקודת `wetness` מקבלת מספר שלם בין 1 ל־32 בדגמים שבהם נקראה רטיבות מספרית נתמכת. ב־L20 Ultra מסדרת R2253 התמיכה תלויה בדגם המדויק ובגרסת הקושחה. `wetness: null` מציין שהבורר המספרי אינו זמין. אם דווחה כמות מים בדידה, זמינות הבחירות נקבעת לפי `waterLevels`.

פקודת `editMap` כוללת `mapId`, `revision` ו־`edit`. הפעולות הן `renameRoom` עם `roomId` ו־`name`, או `noGo` ו־`noMop` עם `bounds`, או `wall` עם `points` במילימטרים. המנוע קורא מחדש את המפה הפעילה ואת מצב המשימה לפני כתיבה, ובודק את השינוי מול המפה השמורה.

`removeRestriction` מקבלת `restriction` מסוג `noGo`, `noMop` או `wall` ואת `index` מאפס ברשימת המפה שנקראה. האימות משווה את ההגבלות שנותרו לאחר המחיקה. לפני שליחה נבדקת התאמה לגרסת המפה הפעילה, לרבות ההגבלות ששמורות בשואב.

`roomProfile` בתוך `editMap` מקבלת `roomId`, `profileRevision` ו־`values` עם `suction`, `water`, `passes` ו־`route` כשנתמך. גרסה עדכנית של המפה ושל הפרופילים נבדקת שוב לפני כתיבה. `mergeRooms` מקבלת `roomId` ו־`otherRoomId`. `splitRoom` מקבלת `roomId` וקו במילימטרים ב־`points`. השואב חייב להיות פנוי.

`cleanGenius` מקבלת `off`, `routine` או `deep`. `cleanGeniusMode` מקבלת `both` או `sweepThenMop` כשהמאפיין מדווח. ניקיון חדרים או אזור דורש ש־CleanGenius יהיה כבוי.

פקודת `mode` עם `thoroughRoute: true` (כך הדף שולח אותה) מוסיפה אחרי אימות המצב כתיבה של המסלול שהמצב מתחיל בו. בשטיפה ובשטיפה אחרי שאיבה זה המסלול האחרון שנבחר באותו מצב, ובלי בחירה קודמת `intensive`. בשאיבה ושטיפה יחד זה תמיד `standard`, ובשאיבה בלבד המסלול נשמר. הבחירה נזכרת כשפקודת `route` של אדם אומתה, לכל שואב ולכל מצב בנפרד, בקובץ `route-choices/<device>.json` בתיקיית הנתונים של המנוע; פקודת `route` עם `expectedMode`, שהיא שלב של תוכנית, אינה נזכרת. מסלול שלא אומת מחזיר `partial`, והמצב עצמו כבר שמור. בלי השדה המסלול אינו משתנה.

פקודת `mode` שבוחרת מצב ניקיון רגיל מכבה תחילה CleanGenius אם הוא פעיל. כתיבת המצב הרגיל תלויה בקריאה חוזרת שמאשרת את הכיבוי. כשהמצב הרגיל המבוקש כבר שמור, מספיק לאמת את הכיבוי.

`snapshot.freshness` מכיל מצב HTTP ו־MQTT וכן `httpAt`, `mqttAt`, `robotAt`, `geometryAt` ו־`progressAt` במילישניות. השדות `robot`, `httpData`, `mqttData`, `geometry` ו־`progress` מציגים את גיל הנתונים בנפרד. נתוני מצב השואב מתיישנים אחרי 90 שניות, גאומטריה אחרי 240 שניות. הדפדפן מנתק ומחדש SSE אם במשך 36 שניות לא קיבל מצב או פעימת חיים. במהלך שחזור שמור, `recovery` מחזיר סיבה כללית ואת מועד הניסיון הבא.

פקודת `setting` כוללת `setting` עם `kind` מתוך ההגדרות שדווחו ב־`deviceSettings`. `volume` מקבל ערך שלם בין 0 ל־100 ושאר ההגדרות מקבלות ערך בוליאני. עוצמת קול ונעילת ילדים זמינות גם במהלך ניקיון.

בתחנה, `autoEmptyFrequency` זמין לפי ערך מדווח ומקבל 1 עד 10 בפקודת `setting`. פקודת `resetConsumable` מקבלת את `id` של החלק מתוך `consumables`, לאחר אישור משתמש. המנוע בודק שוב את זמינות המונה ואת מצב השואב לפני איפוס.

כיול תוכנית הסלון והמטבח כולל `revision`, הזוג `roomIds: [1, 6]`, המלבן `tableExclusion` במילימטרים, `marginMm` ו־`mopPasses` של 1 או 2. בקשת `preview` מחשבת את הכיסוי ללא שמירה. בבקשת `save` שולחים גם `previous` עם מזהה הכיול שקראו או `null` בשמירה ראשונה. השירות קורא את המפה הפעילה מחדש ודוחה גרסה או מזהה שהשתנו ב־409. שתי הפעולות הן פעולות כיול בלבד.

ניהול הודעות קוליות וחבילות מותאמות ל־L20 Ultra: [הוראות והגבלות](voice-packs.md).


### מסלולי ניקוי והגדרות Auto-switch

כאשר השואב מדווח `CleanRoute` בטווח 1–4, `snapshot.routes` במצב שאיבה ובמצב משולב מכיל `standard` ו־`quick` (ערכי פרוטוקול 1 ו־4). במצב שטיפה או שאיבה ולאחריה שטיפה מוצגים גם `intensive` ו־`slow`. ערך מדווח שאינו תואם לבחירות במצב הפעיל אינו מוצג כבחירה פעילה. `CleanType` הוותיק אינו הוכחה לתמיכה במסלולי שאיבה. פקודת `route` נבדקת מול מצב ויכולות טריים ומעדכנת מפתח יחיד ב־4:50.

הגדרות `autoDry`, `mopExtend`, `sideReach` מופיעות ב־`deviceSettings` רק כערך בוליאני מוכר או `null` כשאין תמיכה מזוהה. פקודת `setting` עבורן מקבלת ערך בוליאני, דורשת שואב פנוי וקריאה טרייה של מפתח Auto-switch המתאים (`AutoDry`, `MopExtrSwitch`, `SbrushExtrSwitch`). הכתיבה היא למפתח יחיד ב־4:50 ואימות הקריאה החוזרת בודק גם שינוי נלווה בהגדרות אחרות.

### מתגי ניקוי נוספים (Auto-switch)

אותו חוזה `setting` תומך גם במפתחות הבאים. ערך `false` הוא תמיכה כבויה, `null` או שדה חסר פירושם שאין ערך בוליאני מזוהה. אין ניסיון להפעיל יכולת לא מדווחת או לכתוב ערך שאינו 0/1. שינוי בזמן עבודה חסום.

| שדה API | מפתח 4:50 | הגדרה |
|---|---|---|
| `collisionAvoidance` | `LessColl` | הפחתת התנגשויות |
| `floorDirection` | `MaterialDirectionClean` | ניקוי בכיוון הרצפה |
| `intensiveCarpet` | `CarpetFineClean` | ניקוי שטיחים יסודי |
| `gapCleaning` | `LacuneMopScalable` | ניקוי מרווחים צרים |
| `mopUnderFurniture` | `MopScalable2` | שטיפה מתחת לרהיטים |
| `smartDrying` | `SmartDrying` | ייבוש חכם |
| `fillLight` | `FillinLight` | תאורת עזר בחשכה |
| `petFocusedCleaning` | `PetPartClean` | ניקוי ממוקד חיות מחמד |

מקור מיפוי: [types.py](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [switch.py](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/switch.py), `set_auto_switch_property` ב־device.py. אלה מיפויים ממימוש קהילתי, לא מפרט יצרן או אימות חומרה. אין להרחיב כך שדות בעלי קודים מרובי מצבים, ערכים שליליים או תלות במאפייני קושחה.

### תדירות הארכת המגב (Auto-switch רב־ערכי)

`snapshot.deviceSettings.mopExtendFrequency` הוא אחד מ־`standard`, `intelligent`, `high`, או `null` (לא זמין); במנוע קודם השדה עשוי להיות חסר. המיפוי של `ExtrFreq` ב־4:50 הוא 7, 1, 2 בהתאמה, לפי `DreameVacuumMopExtendFrequency` ב־types.py וה־select.py של Tasshack. המימוש אינו מניח שקוד 0 או ערך שלילי הם תדירות תקינה. השדה מוצג ונגיש לכתיבה רק כאשר `MopExtrSwitch=1` וגם `ExtrFreq` מדווח ערך מוכר. זוהי הגבלה שמרנית של HomeHub, ולא טענה שכל קושחה דורשת אותה.

דוגמת `command` בתוך מעטפת פקודה מאומתת: `{"kind":"setting","setting":{"kind":"mopExtendFrequency","value":"high"}}`. הפקודה דורשת שואב פנוי, קריאה טרייה, וכתיבה בלעדית ל־`ExtrFreq`. בדיקת הקריאה החוזרת הקיימת מאמתת גם את שימור מתג הארכת המגב, המסלול, המים ושאר המפתחות. ערכי פרוטוקול גולמיים או שם בחירה לא מוכר נדחים. אין שינוי בפורמט קיצורים, במפה או במסד הנתונים.


### ניקוי חוזר ושטיפת מגבים חוזרת

`deviceSettings.autoRecleaning` (`SmartAutoMop`) ו־`deviceSettings.autoRewashing` (`SmartAutoWash`) הם אופציונליים, עם ערכים `off`, `deepMode`, `allModes` או `null`. מיפוי מפורש לפי `DreameVacuumSecondCleaning`, `set_auto_recleaning`, `set_auto_rewashing` במקור Tasshack: 1 = יסודי בלבד, 2 = כל המצבים; 0, ‎-1, ‎-2 מוצגים ככבוי. בעת כיבוי ערך חיובי נשלח הערך השלילי המקביל; כאשר כבר כבוי נשמר הקוד המדווח. ערכים אחרים או מפתח חסר אינם מוכרים. זו הרחבה טיפוסית, לא מתג בוליאני. המקור הקהילתי אינו מפרט יצרן, ולכן תמיכה מדווחת עדיין אינה אימות חומרה.

דוגמת פקודה: `{"kind":"setting","setting":{"kind":"autoRewashing","value":"deepMode"}}`. לפני כתיבה המנוע דורש מפה שמורה מזוהה עם תצפית חיה (לא מפה זמנית), ואז קורא מחדש מצב שואב ו־4:50. השואב חייב להיות פנוי גם אחרי בקשת עצירה. המפתח והקוד המדויק המשמשים לכתיבה משמשים גם לאימות הקריאה החוזרת ולשחזור קבלה אבודה. `-2` אינו נחשב מאומת אם התקבל `0` או `-1`. שינוי בהגדרות שכנות, במסלול או במים מזוהה באמצעות מנגנון האימות הקיים. אין שינוי במפה עצמה, בקיצורים או במסד הנתונים.

מקורות: [Tasshack types.py](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [device.py](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [select.py](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/select.py); [codec הנעול של dreame-control](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/codec/auto_switch.rs).

## הגדרות תחנה וזיהוי שטיחים — מאפייני MIoT נפרדים

- `deviceSettings.carpetSensitivity`: `low`, `medium`, `high`, או `null` (שדה חסר מותר בגרסת מנוע קודמת). מיפוי 4:28 = 1/2/3. נדרשת גם הגברת שטיחים פעילה (4:12) והיעדר דיווח על מאפיין זיהוי השטיחים החדש 4:33. זו הגבלה שמרנית להגדרת הרגישות הישנה בלבד; לא מחליפה אסטרטגיות שטיחים בדגמים חדשים.
- `deviceSettings.smartMopWashing`: מתג בוליאני ב־28:22, כאשר 4:34 (שטיפת מגבים במהלך משימה) מדווח פעיל.
- `deviceSettings.silentDrying`: מתג בוליאני ב־28:27. אין לשנות במהלך פעולה, כולל שטיפה או ייבוש בתחנה.

המאפיינים החדשים זמינים רק עם ערכים מדווחים מוכרים. שני מתגי התחנה נשמרים בטיפוס שהשואב מדווח (0/1 מספרי או boolean). המנוע קורא אותם מהשואב בבקשת טלמטריה אופציונלית נפרדת ומוגבלת בזמן, בכפוף לפרופיל וליכולות המדווחות; המטמון הענני לבדו אינו מקור ערכים עבורם. לפני כתיבה נקראים המאפיין המבוקש, תנאי התלות ומצב הפעילות. כל שינוי כותב מאפיין אחד בלבד דרך פקודת `setting` הקיימת, עם קריאה חוזרת של ערך היעד. לאחר הפקודה מרועננים גם מאפייני התלות שנקראו בהכנה. אין הבטחה שהקושחה לא תשנה הגדרות תחנה תלויות בעצמה.

דוגמה: `{"kind":"setting","setting":{"kind":"carpetSensitivity","value":"high"}}` בתוך מעטפת הפקודה הרגילה. עבור `smartMopWashing` ו־`silentDrying` נדרש `value` בוליאני. אין כתיבה לערכי פרוטוקול לא מוכרים. אין שינוי בפורמט מפות, קיצורים או מסד הנתונים.

מקורות מיפוי: [פרופיל dreame-control הנעול](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/profile/table.rs), [Setting הנעול](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame/src/settings.rs), [Tasshack types.py](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [select.py](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/select.py), [switch.py](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/switch.py).


### הגדרות שטיחים מתקדמות (L20 Ultra / X40 Ultra)

- `deviceSettings.cleanCarpetsFirst` — ניקוי שטיחים תחילה, MIoT 28:2.
- `deviceSettings.sideBrushCarpetRotate` — סיבוב המברשת הצדדית בשטיחים, MIoT 28:29.

שני השדות מקבלים `true`/`false` כאשר קיים ערך מוכר, `null` כשהיכולת או תנאיה אינם מזוהים, או שדה חסר במנוע קודם. התמיכה אינה נובעת משם הדגם. נדרשים זיהוי שטיחים פעיל (4:33) ואסטרטגיית ניקוי מדווחת (4:36) בקודים 2–5. מדיניות שמרנית: הימנעות, חצייה, קוד 6 בעל משמעות שונה בין מימושים, וכל ערך לא מוכר או חסר, אינם מאפשרים את שני המתגים. אין שינוי אוטומטי של אסטרטגיית השטיחים או חיבור המגבים.

פקודה לדוגמה: `{"kind":"setting","setting":{"kind":"cleanCarpetsFirst","value":true}}`. המנוע קורא מחדש את הפעילות, המאפיין המבוקש ושני תנאי התלות. אין הפסקת ניקיון אוטומטית לשם שינוי ההגדרה. הכתיבה למאפיין יחיד נשמרת בטיפוס המספרי/בוליאני שנקרא, והאימות משתמש במנגנון הקריאה החוזרת הקיים. מאפייני 28:2 ו־28:29 נקראים בטלמטריה אופציונלית נפרדת עם timeout של שלוש שניות, אינם מתקבלים ממטמון הענן לבדו, ונקראים מחדש יחד עם התלויות לאחר פקודה.

מקורות: [פרופיל הספרייה הנעולה](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/profile/table.rs), [תנאי זמינות ומיפוי Tasshack](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [הוראות יצרן לסיבוב מברשת ב־X40](https://support.dreametech.com/hc/en-us/articles/12948851868559-How-to-Enable-the-Side-Brush-Rotation-on-Carpet-for-X40-Ultra). אין שינוי במסד הנתונים או במפות ובקיצורים.

### אסטרטגיית שטיחים וחיבור מגבים (L20/X40 וקושחות תואמות)

- `deviceSettings.carpetStrategy`: `avoid` (4:36=1), `adaptive` (2), `removeMop` (3); `null` אם לא ניתן לזהות אסטרטגיה בטוחה.
- `deviceSettings.autoMountMop`: מצב 4:45. נדרש זיהוי שטיחים פעיל (4:33), ערך חיבור מגבים מדווח ואסטרטגיה נתמכת. `removeMop` אפשרי רק כאשר 4:45 פעיל. לא מכבים את 4:45 כאשר 4:36=3; בוחרים תחילה אסטרטגיה אחרת.
- `deviceSettings.autoAddDetergent`: 4:37, ערכי 0/1 שלמים בלבד. ערך 2 מציין אי־זמינות וערך 3 אינו נכתב באמצעות המתג הבינארי.
- פקודות: `{"kind":"setting","setting":{"kind":"carpetStrategy","value":"adaptive"}}`, או `autoMountMop` / `autoAddDetergent` עם ערך בוליאני.
- ההגדרות מבוססות על הקריאה הקיימת של שירות 4. לפני כתיבה נקראים מחדש מאפיין המטרה והתלויות, ונדרש מצב פנוי. כל בקשה כותבת מאפיין אחד ומאמתת אותו בקריאה חוזרת. אין שינוי מרומז של זיהוי שטיחים או חיבור מגבים. קודים 4–7 ומצבים לא מזוהים אינם חלק מבורר זה.
- מקורות: [פרופיל Dreame Control הנעול](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/profile/table.rs), [Tasshack types](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [Tasshack device](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [הנחיות Dreame להוספת חומר ניקוי ב-X40](https://support.dreametech.com/hc/en-us/articles/12948750105871-How-to-Resolve-the-Issue-of-No-Automatic-Distribution-of-Detergent-on-X40-Ultra-X30-Ultra-or-L10s-Pro-Ultra).

### בחירת טמפרטורה ועוצמת שטיפה בתחנה

- `deviceSettings.waterTemperature`: `normal`, `mild`, `warm`, `hot` (MIoT 28:8, קודים 0–3). נדרשים 4:34 פעיל ו־28:22 מדווח וכבוי. ערך 4 (`MAX`) תלוי ביכולת נוספת של הקושחה; לא נחשף ולא מוחלף כאשר הוא מדווח. אין המרה למעלות צלזיוס ללא מפרט הדגם.
- `deviceSettings.mopWashLevel`: `waterSaving`, `daily`, `deep` (4:46, קודים 0–2). ב־L20 `r2253w / 4.3.6_1639` המנוע קורא את המאפיין גם אם גילוי ראשוני החמיץ אותו. במנגנון השטיפה הזה `storedMopWashLevel` הוא הדרגה שנקראה גם כששטיפה אוטומטית כבויה. שינוי דורש 4:34 פעיל, דיווח תקף של 4:50 וללא SuperWash פעיל או סותר. תחנה עם מנגנון שטיפה חכמה או בקרת טמפרטורה ממשיכה במסלול שלה. אימות שינוי שומר על מצב 4:34 ו־SuperWash.
- שני השדות אופציונליים ב־API; `null` כשאין ערך נתמך. פקודות לדוגמה: `{"kind":"setting","setting":{"kind":"waterTemperature","value":"hot"}}` או `{"kind":"setting","setting":{"kind":"mopWashLevel","value":"deep"}}`.
- מנגנון הקריאה האופציונלית של התחנה כולל 28:8. כל פקודה כותבת מאפיין יחיד בלבד, דורשת שואב פנוי ומאמתת את הערך בקריאה חוזרת. לאחר שינוי שטיפה חכמה מרועננים גם הבוררים התלויים בה. לא משנים תזמון, מפות או סנכרון.
- מקורות: [Tasshack types](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [Tasshack device](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [פרופיל Dreame Control הנעול](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/profile/table.rs).

### זיהוי נוזלים ושטיפה חמה בתחנות ותיקות

- `deviceSettings.stainAvoidance`: מפתח `StainIdentify` בתוך 4:50. הערך 1 מציין כבוי ו־2 פעיל. נדרש דיווח מספרי תקין של 4:22 עם דגל FLUID פעיל (8). צורת JSON ישנה וערכים אחרים אינם נתמכים בשלב זה. אין שינוי של הגדרות AI אחרות.
- `deviceSettings.hotWashing`: מפתח `HotWash` בתוך 4:50 (0/1), רק כששטיפת המגבים פעילה (4:34), אין מאפייני תחנה חכמה 28:22 או טמפרטורה 28:8 ואין תמיכה מזוהה בהם או דגל SMART_MOP_WASHING. דרוש גילוי יכולות. אין הסקת תמיכה לפי שם דגם.
- פקודות: `{"kind":"setting","setting":{"kind":"stainAvoidance","value":true}}` או `hotWashing` עם ערך בוליאני. קריאת ההכנה כוללת את כל התלויות ואת MODE/WATER/WETNESS הדרושים לאימות כתיבה ב־4:50. המנוע מאמת את הקוד שנכתב ואת יתר המפתחות.
- `SuctionMax` ותדירות שטיפה `BackWashType` אינם מתגים עצמאיים: המימוש של Tasshack מתאם אותם עם עוצמת השאיבה הרגילה או ערך תדירות השטיפה. נדרש מימוש מתואם ואימות טווחי הדגם לפני חשיפה.
- מקורות: [Tasshack types](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [switch](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/switch.py), [device](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [AI codec (pinned)](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/codec/ai_obstacle.rs).


### שטיפה יסודית במיוחד ואיתור השואב

- `deviceSettings.ultraCleanMode`: מפתח `SuperWash` במאגר 4:50, ערכי 0/1 בלבד. דורש 4:34 ו־4:51 פעילים, תחנה ותיקה שזוהתה בגילוי יכולות, ללא 28:22/28:8 מדווחים או מוכרים וללא דגל SMART_MOP_WASHING. `null` כאשר התנאים אינם מתקיימים. פקודה `{"kind":"setting","setting":{"kind":"ultraCleanMode","value":true}}`. אין הפעלה אוטומטית של מילוי מים, אין שינוי של יתר מפתחות 4:50, ומצב SuperWash פעיל מסתיר את בורר 4:46. שינוי דורש שואב פנוי וקריאה טרייה.
- `{"kind":"locate"}`: פעולה 7:a1 ללא פרמטרים, בהינתן ערך עוצמת קול טרי ותקין ושואב פנוי. אין תנועה, שינוי עוצמת קול או החלפת עבודה. אינה זמינה תחת בעלות משימה מתואמת או נעילת התאוששות; החזקת מפה ידנית רגילה מאפשרת איתור כמו יתר הפקודות שאינן משנות את המפה. הפקודה עוברת דרך יומן הפקודות הקיים; תשובת קוד 0 היא `accepted` ולא `verified`, כי אין תצפית המאמתת את הצליל. אין שידור חוזר אוטומטי. כפתור במסך ההגדרות של שואב מחובר המדווח על עוצמת קול. אין כפתור במצב הדגמה.
- מקורות: [Tasshack types](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [Tasshack device](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [Dreame Control commands — pinned](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/commands.rs).


### תנועת מגב ותנאי ניקוי שטיחים

- `deviceSettings.mopPadSwing`: מנגנון ותיק `MopScalable` ב־4:50, ערכים סמנטיים `off`, `auto`, `daily`, `weekly`. קודי הפרוטוקול הם 0, 1, 2, 7; גם ‎-1, ‎-2, ‎-7 מייצגים כבוי עם שמירת הבחירה הקודמת. כיבוי ממצב חיובי שולח את שלילתו; כיבוי חוזר משמר את הערך. דוחים ערכים לא מוכרים.
- `{"kind":"setting","setting":{"kind":"mopPadSwing","value":"weekly"}}`: קריאה טרייה, כתיבה של מפתח יחיד, אימות מלא של מאגר ההגדרות. הבורר מוסתר כאשר קיימת עדות למנגנון הארכת מגב (`MopExtrSwitch`, `ExtrFreq` או יכולת MopExtend שהתגלתה), גם כשההארכה כבויה.
- `intensiveCarpet` דורש מעתה זיהוי שטיחים פעיל (4:33) ואסטרטגיית ניקוי מתאימה (4:36, קודים 2–5); שני התנאים נבדקים גם לפני כתיבה, בלי לשנות אותם אוטומטית.
- מקורות: [Tasshack types](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [device](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [select](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/select.py), [dreame-control discovery](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/discovery.rs).

### תזמון טעינה בשעות מוגדרות

- `deviceSettings.offPeakCharging`: `{ "enabled": false, "start": "22:00", "end": "08:00" }` או `null`; שדה חסר מותר במנוע ישן. מקור: MIoT 3:3, `OffPeakCharging` בספריית Dreame Control המוצמדת. הערך נכלל בקריאת הטלמטריה של שירות 3, ללא שאילתת תקשורת נוספת. נדרש דיווח תקין ולא די בשם דגם. הזמנים מוצגים לפי שעון השואב, ללא המרת אזור זמן במחשב; חלון שחוצה חצות מותר.
- פקודה `{"kind":"setting","setting":{"kind":"offPeakCharging","value":{"enabled":true,"start":"23:30","end":"06:15"}}}`. עורך השעות שומר טיוטה מקומית עד לחיצה מפורשת על שמירת תזמון טעינה. שינוי בתצפית השואב מאפס את הטיוטה הישנה. בזמן עבודה או נעילת פקודות אין אפשרות לשמור. המנוע דוחה ערכים חסרים, טיפוסים בלתי חוקיים, שעות מחוץ לטווח וחלון פעיל עם שעת התחלה זהה לשעת הסיום.
- כתיבה יחידה: קריאה טרייה של 3:3, שימור כל שדות הקושחה הנוספים, קידוד באמצעות `OffPeakCharging::encode`. אימות סמנטי של הערך המלא כולל השדות הנוספים, גם אם סדר מפתחות JSON השתנה. שינוי בשדות נוספים מסווג כ־`settingsChanged`; תוצאה חסרה/שונה אינה `verified`. יומן הפקודות שומר בדיקת `offPeak` שמאפשרת תצפית חוזרת בלי לשלוח מחדש את הפקודה.
- אימות מספרי רגיל דורש שני ערכים ניתנים להמרה; שתי תוצאות `None` אינן שוויון. אין שימוש באימות מספרי עבור אובייקט התזמון.
- אין שינוי ב־ResumeCleaning, DND, סנכרון, מפות או קיצורים. תזמון טעינה אינו הבטחה לטעינה בשעה מסוימת ללא תלות במצב הסוללה והקושחה. המקורות: [codec מוצמד](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/codec/off_peak.rs), [Tasshack mapping](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [Tasshack setter](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [X40 Ultra — Dreame](https://global.dreametech.com/products/x40-ultra). תמיכה בפועל תלויה בדיווח המכשיר ובקושחה.

### שעות שקטות (DND)

- `deviceSettings.dndSchedule`: `{ "source":"legacy" | "task", "enabled":true, "start":"22:00", "end":"08:00" }` או `null`; שדה אופציונלי למנוע ישן. שירות 5 ומדיניות 28:14–16 נקראים בקבוצה נפרדת עם timeout של חמש שניות, גם אם בדיקת גילוי קודמת לא זיהתה אותם. אין שימוש בתוצאת cache כתחליף לקריאת DND. תצפית DND שפג תוקפה (90 שניות) מוסתרת בנפרד גם כשהשואב עדיין מחובר.
- במנגנון 5:4, `dndTaskWindow` מקבל `{enabled,start,end}` ומעדכן רשימה ריקה או משימה יומית אחת (`wk=127`). ברשימה ריקה מוצגת ברירת המחדל 22:00–08:00 כטיוטה כבויה, לפי אתחול Tasshack. רשימות מרובות או שבועיות אינן ניתנות לשינוי דרך עורך זה. נשמרים מזהה המשימה וכל שדות הקושחה; האימות משווה את הרשימה המלאה. כשל קריאה של 5:4 בשואב עם תמיכה ידועה אינו מתיר שימוש במנגנון הישן.
- במנגנון 5:1–3, `dndEnabled` מקבל boolean, `dndStart` ו־`dndEnd` מקבלים `HH:MM`. כל פקודה כותבת מאפיין אחד ומאמתת אותו; אין שמירה אטומית של כל שלושת המאפיינים. שני הזמנים והמתג נקראים לפני שינוי. אין הפעלה של חלון ריק; חציית חצות מותרת. אם שינוי שתי שעות יוצר חלון ביניים ריק, יש לכבות את המתג, לשנות כל שעה ולהפעיל מחדש במפורש.
- כל הפקודות עוברות את נעילת הפקודות הרגילה ואת תנאי השואב הפנוי. בדיקת האימות של זמני HH:MM ושל רשימת המשימות נשמרת גם ביומן לצורך בירור תוצאה לא ודאית. עורך השעות אינו משנה מדיניות השתקה, ריקון או חידוש ניקיון נפרדת, ואינו קובע שעות לפי אזור הזמן של המחשב.
- שלושה מתגים עצמאיים `dndDisableResumeCleaning` (28:14), `dndDisableAutoEmpty` (28:15), `dndReduceVolume` (28:16) זמינים רק כאשר לפחות חלון שקט תקין פעיל ומדווח ערך בוליאני או 0/1. נדרשת קריאה טרייה של החלון והמתג, וכתיבה ממוקדת עם אימות. לאחר שינוי החלון המתגים נקראים מחדש.
- מקורות: [DND codec מוצמד](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/codec/dnd.rs), [Tasshack device setters](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py).

### Existing quiet-hour windows and durable verification (2026-12-15)

- `deviceSettings.dndTaskList` is optional/nullable. It represents a non-daily task or several existing tasks from MIoT 5:4 as `{revision: UUIDv5, tasks:[{id,enabled,start,end,weekdays}]}`. The revision covers the complete observed JSON list (including unknown fields); valid IDs are unique positive u32 values and weekday masks are 1..127. Unknown firmware fields are not published in the snapshot. Stale DND observations hide the list independently of the main connection.
- `setting: {kind:"dndTaskEdit",value:{id,revision,window:{enabled,start,end}}}` edits only the identified task. The engine re-reads 5:4, checks the revision and rejects a stale/unknown ID before writing. The requested window is validated in robot-local wall-clock time. Every other task, mask, identity and unknown field is preserved; the readback compares the full list. The revision guard protects against changes before preflight, not simultaneous writes by independent external apps between read and write.
- Existing empty/single daily and legacy editors remain compatible. This release edits enable/start/end of existing non-daily or multiple windows only: it does not assign weekday bit positions, add/remove extra tasks, or generalize the DND behavior switches to multi-task firmware.
- Durable command checks for Auto-switch, DND task-list and off-peak charging store SHA-256 proofs of canonical expected JSON, not unbounded blobs. Auto-switch also retains expected MODE/WATER/WETNESS fields. Old journal check formats remain readable; matching the target key alone in an old Auto-switch receipt yields unavailable, not proof of preserved settings. Journal bound remains 1024 bytes. Observation is current-state comparison, not proof that a historical write caused it.

### תיאום מצב ניקוי ושאיבה — אימות משולב

- הפקודות הקיימות `mode` ו־`suction` אינן משנות את חוזה הבקשה. מנוע Rust קורא מחדש 4:23, 4:5, 28:1, 4:4 ו־4:50 לפני כתיבה. כאשר נדרשת יציאה מ־SmartHost או SuctionMax, הוא שומר הוכחת תוצאה צפויה ביומן לפני הכיבוי, כותב מפתח יחיד, קורא מחדש את התלויות, ומשלים את הפקודה רק אם המתג כבוי ושאר ההגדרות שנצפו נשמרו. הערך הראשי עשוי להשתנות כתוצאה מכיבוי המתג ולכן נבנה מחדש מהתצפית הטרייה.
- `compositeFull` שומר SHA-256 של מאגר Auto-switch הצפוי (כולל שדות שאינם מספריים) וארבעה ערכים מספריים בסדר קבוע MODE/WATER/WETNESS/SUCTION. הוכחה חדשה נשמרת גם אם אין צורך בכתיבה שנייה. תוצאה חלקית אינה הצלחה עקב ACK בלבד. אין ניסיון חוזר אוטומטי או rollback עיוור. הוכחה חסרה או סותרת אינה מאשרת תוצאה לאחר ניתוק. קריאת פורמטי יומן קודמים נשמרת במנוע החדש; אין לשנמך מנוע עם פקודות חדשות שעדיין ממתינות לבירור.
- `SuctionMax`: אם דווח 1, שינוי שאיבה רגילה מבטל אותו תחילה ומאמת את הכיבוי. אם דווח 0, כתיבת השאיבה הרגילה מאומתת עם יתר התלויות. ערך בלתי מוכר או אובדן תצפית של מפתח שהיה ידוע נדחים. אם המפתח אינו מדווח ולא היה ידוע, נשמר מסלול השאיבה הרגילה. תחילת שלב ניקוי פרטי עם שאיבה מפורשת נדחית אם SuctionMax פעיל. אין עדיין פקודה להפעלת SuctionMax או שינוי סכמת קיצור שמור.
- אבחון חומרה לקריאה בלבד כולל שלושה שדות אופציונליים/nullable: `suctionMax`, `backWashType`, `washInterval`. האחרון הוא הערך האמצעי של 4:23 כפי שפוענח, לא יחידת זמן או שטח מובטחת. אין כתיבת BackWashType בעדכון זה.
- התיאום משתמש ביומן, בהרשאה ובנעילת הפקודות הקיימים. הוא אינו טרנזקציה אטומית מול Dreamehome: שינויים חיצוניים בין קריאה לכתיבה, או שינוי חיצוני של הערך הראשי בזמן כיבוי המתג, אינם ניתנים להבחנה מלאה משינוי קושחה. אין דריסת ערכים לצורך שחזור אוטומטי.
- מקור התלות: [Tasshack device setters](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [Tasshack mappings](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [codec pinned](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/codec/auto_switch.rs). נדרשת בדיקה פיזית בשני הדגמים.

### SuctionMax (2026-12-15)

`{kind:"suction",value:"maximum"}` requests the special Auto-switch SuctionMax, not the regular stored `Level` (`turbo` / `max` semantics are unchanged). Snapshot fields `maximumSuctionActive` (boolean or null) and `maximumSuctionAvailable` (boolean) are optional for old engines. The latter requires an observed switch, a free robot in manual sweep mode, a known fan level, explicit disabled room customization, and fresh dependencies. Unverified extended modes and saved shortcuts do not use this value. The command preserves the neighboring Auto-switch values and packed cleaning settings; readback and the compact durable proof also require customization to remain off. Selecting a regular level uses the existing coordinated shutdown path.


### Cleaning program and progress (2026-12-23)

- `cleaningProgress` is optional/nullable, 0–100 integer from 4:63, which the robot sends in notifications only. It is the progress of the current robot task, never of a whole program. Observed on `dreame.vacuum.r2253w` (4.3.6_1639): a native mop-after-vacuum program is two robot tasks. The first counts to 100 while the map holds only vacuum strokes, the robot returns and washes its pads with task status 0, and a second task restarts the count for mopping.
- The robot sends 4:63 only when the number changes, so a held value is current for as long as its task runs. It is dropped when the task ends or restarts, when MQTT notifications have been lost for 90 seconds, or when the task status itself is stale.
- Notifications do not reach every network, so the percentage that the cloud keeps is used too. It counts only when the cloud keeps the same running task status and received the percentage after it, and it never replaces a newer notification or crosses into the next activity of the task. While the cloud goes on confirming it, lost notifications do not drop the percentage. That the cloud keeps 4:63 for these robots has not been measured.
- `cleaningEstimate` is optional/nullable, 0–99, and is sent only while a task runs without a `cleaningProgress`. It is the part of the floor that the strokes of the current activity on the live map cover, out of the rooms or areas that the frame names (or the whole floor), without no-go areas. It takes 90% of that floor as all of it, because the robot does not reach the rest. The frame does not say how often the same floor is cleaned, so with several passes the estimate is ahead of the work. A client labels it as an estimate. It has been tested with drawn paths only, not against a real run. It is 0 when the beginning of the present task was seen and the robot has not cleaned in it yet, as in the wash that opens the second stage.
- `cleaningTask` is optional: `{program,activity,stage,stages,stageDone,stageActivities}`. `program` is the selected mode or `shortcut`, `schedule`, `cleanGenius`, `customized`. `activity` (`sweep`, `mop`, `both`) and `stage` are null when the robot's state and the live map do not establish them; a client must then not name a stage. For a shortcut, `stages` comes from the shortcut's own definition, read once in every task of it, and `stage` from the reported mode or, where stages share a mode, from the tasks that were counted. `stageActivities` is sent for such a shortcut only: one activity for every stage, or null when the rooms of a stage differ. After the first stage ends, the program is kept for up to 300 seconds while waiting for the second task.
- `localRun` `{stage,total,program}` describes a multi-stage run owned by the local engine. `sharedRun.program` is the optional program of a coordinated run; an older engine rejects the unknown field, and the coordinator then repeats the projection without it.
- The whole-program percentage in the web client is an estimate that gives every stage equal weight, and is labelled so. The robot does not report one.

### Station drying and guarded property writes (2026-12-15)

- The web client shows the drying on the dashboard and the station page as a ring and a bar with `dryingProgress`, or with the percentage of `dryingEstimate` marked `~`, and with about how long is left. Without either there is no card: the state of the station already says that the pads are drying. A cleaning program in progress keeps its own card on the dashboard.
- `deviceSettings.dryingTime` is optional/nullable. The current conservative profile offers 2, 3 or 4 hours on `dreame.vacuum.r2253w` and `dreame.vacuum.r2416c` only, if 4:40 reports one of those integer values, a self-wash base is observed and AutoDry is enabled. SilentDrying must be off if reported. On r2253w firmware 4.3.6_1639 Dreamehome changed 4:40 from 3 to 4 with SmartDrying still 1. This exact profile hides and rejects the standalone SmartDrying switch and accepts either known flag value for duration changes. All other profiles require SmartDrying off if reported. A missing known dependency or an invalid value blocks edits. The dock and settings pages share these controls and guards.
- `storedDryingTime` reports a fresh integer from 4:40 even if editing is blocked. The UI displays it with the same 2–4 hour choices and disables changes until the guarded `dryingTime` value is available.
- `deviceSettings.autoEmptyMode` reports `off`, `standard`, `high` or `low` from 15:1. This editor is limited to the documented non-intelligent L20 profile and requires a fresh valid integer before dispatch. Turning on via the switch selects standard. Choosing a frequency turns on that policy. Firmware without the qualified profile retains its existing 15:2 editor when observed, and stale 15:2 data is read-only. 15:3 and 15:5 remain station status only.
- `GET /api/v1/diagnostics/hardware` includes `stationSettings`, a bounded direct read of station properties with reply codes, known access and discovery status. The returned 4:50 fields are restricted to the listed drying and washing keys. The report includes the corresponding published settings and never triggers a station action.
- `{kind:"setting",setting:{kind:"dryingTime",value:3}}` reads 4:40, 4:50 and 28:27 before writing, uses the ordinary idle/command ownership checks, and writes only 4:40. It never switches off quiet or intelligent drying implicitly. `guardedStation` receipts persist the expected integer and SHA-256 of the complete observed auto-switch store and quiet-drying state. The same guard mechanism is used by `waterTemperature` (28:8), preserving the observed self-clean and smart-wash states (4:34 and 28:22). Missing or conflicting readback cannot verify a command. A simultaneous write from an external application is not atomic with these checks. Old receipt formats remain readable; do not downgrade with unresolved new receipts.
- `deviceSettings.washFrequency` is optional/nullable, read-only: `{method:"area"|"time",interval: positive integer}` or `{method:"room"|"smart",interval:null}`. It is decoded from BackWashType and the middle byte of 4:23 only with self-clean enabled; unknown/inconsistent reports are suppressed. Area is in square metres and time in minutes. No interval/method setter is provided before firmware-specific bounds and coordinated writes are verified.
- `dryingProgress` is optional/nullable, 0–100 integer from push-only 4:64 while the station (4:25), or the robot's state (2:1) alone, reports drying. The robot sends 4:64 only when the number changes (observed every 108 seconds with a duration of 3 hours, so it is the share of the chosen duration), and a held value is current for as long as the same drying goes on. Notifications do not reach every network, so the value that the cloud keeps is used too, when the cloud received it after it received the beginning of the present drying; both times are the cloud's. It is dropped when the drying ends, and when neither notifications nor the cloud answered for 90 seconds.
- `dryingEstimate` is optional/nullable: `{percent, minutesLeft}`. With a `dryingProgress` it is that percentage of `dryingTime`. Without one it is the time that passed since the drying began: a beginning seen by this engine, or the time at which the cloud received it, used only after two answers gave the same time. If the cloud renews that time during the drying, or no manual duration is in force, there is no estimate. `GET /api/v1/diagnostics` tells in `dryingProbe` which of them is known. Not measured on a robot yet: whether the cloud of the L20 keeps 4:64 and the time of 4:25.
- Sources: [pinned property table](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/profile/table.rs), [Tasshack device setters and drying progress](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [Tasshack property and availability mapping](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py).

### ניהול חלונות שקט — הרחבת רשימת DND (2026-12-15)

- ברשימת 5:4 טרייה ותקינה, `deviceSettings.dndTaskList` כולל גם חלון יומי יחיד ואת הדגל האופציונלי `managementSupported: true`. רשימה ריקה מדווחת באמצעות `dndTaskEmptyRevision` בלבד (ללא רשימה ריקה ב־`dndTaskList`, כדי לשמר חוזה v1). העדר שני השדות אינו הוכחת תמיכה. שני השדות נפסלים כאשר התצפית מתיישנת.
- פקודות `setting`: `{kind:"dndTaskAdd",value:{revision,window:{enabled,start,end}}}` ו־`{kind:"dndTaskDelete",value:{revision,id}}`. עריכה קיימת משתמשת ב־`dndTaskEdit` גם לחלון יחיד. כתיבה נדרשת רק בשואב פנוי, מול תצפית טרייה עם אותה גרסה. חלון חדש יומי בלבד (`wk=127`, `ss=0`), עם מזהה חדש; עריכת חלון קיים משמרת את מסכת הימים ואת כל שדות הקושחה. מחיקה דורשת מזהה קיים ואישור בממשק. אין כתיבה ל־5:1–5:3 במסלול הרשימה.
- כל השינוי הוא כתיבה אחת לרשימה עם הוכחת SHA-256 מלאה ביומן. אימות לאחר ניתוק משווה את כל הרשימה, גם לאחר מחיקת החלון האחרון. אין שליחה חוזרת אוטומטית או שחזור דורס. מספר החלונות המרבי בקושחה וסדר הביטים של ימי השבוע אינם מאומתים; 128 הוא גבול בטיחות מקומי ולא הבטחת תמיכה. אין להציג בחירת ימים חלקית. מקור פורמט: dreame-control הנעול, `crates/dreame-model/src/codec/dnd.rs`; הרחבת ניהול רשימה: foXaCe/dreame-vacuum `device_setters.py` ו־`docs/dev/dnd-tasks-design.md`. נדרש אימות חומרה בשני הדגמים.

### חומר ניקוי לרצפה וחלונות שקט מרובים (2026-12-15)

- `deviceSettings.moppingWithDetergent` הוא שדה bool/null אופציונלי. מקור: [Tasshack types.py במזהה נעול](https://github.com/Tasshack/dreame-vacuum/blob/fec086caf064f2681e8bcc7be20a0d0ef54f444d/custom_components/dreame_vacuum/dreame/types.py) ו-[switch.py](https://github.com/Tasshack/dreame-vacuum/blob/fec086caf064f2681e8bcc7be20a0d0ef54f444d/custom_components/dreame_vacuum/switch.py). 28:52 הוא מתג רצפה נפרד מ-4:37; 27:4 מדווח מצב מיכל (0 מותקן, 1 מושבת, 2 חומר ניקוי נמוך). המימוש מצומצם לפרופיל תחנה עם שני ערכים שלמים בינריים ומצב 0/2 מדווח וטרי. אין תמיכה בערכים מורחבים, אין זיהוי לפי שם דגם ואין הבטחה שהמאפיין זמין ב-L20/X40. `{"kind":"setting","setting":{"kind":"moppingWithDetergent","value":true}}` כותב רק 28:52 במצב פנוי. הוכחת `GuardedStation` כוללת את 4:37 ו-27:4, ואימות לאחר ניתוק אינו משדר מחדש. הכתיבה הקיימת ל-4:37 נשארה ללא שינוי. בקריאת התצפיות מנוע מסנן מאפיינים שאינם כלולים בפרופיל/יכולות; אין ניסיון להפעיל תכונה חסרה. אין שחזור אוטומטי של שינוי חיצוני.
- מדיניות DND ב-28:14–16 זמינה גם ברשימה תקינה עם חלון שבועי או מספר חלונות, כאשר לפחות אחד מופעל ולא ריק ואין חלון מופעל בעל שעות זהות. התצוגה, preflight ופסילת הטריות מכבדים את הרשימה; אין שינוי למסכות ימים, למבנה החלונות או לפקודות המדיניות עצמן.


### לחץ וטמפרטורת מגב, מגבלת טעינה ואבחון AI (2026-12-15)

- `deviceSettings.mopPressure` (`light`/`normal`, 28:86, 0/2), `mopTemperature` (`normal`/`warm`, 28:46, 0/1) ו-`batteryChargeLimit` (28:47, 80/90/100) הם שדות אופציונליים או `null`. כתיבה באמצעות `{kind:"setting",setting:{kind:"mopPressure",value:"normal"}}`, וכן `mopTemperature` ו-`batteryChargeLimit` באותו מבנה. אין שיוך תמיכה לשם דגם. נדרש ערך שלם תקין שנצפה ישירות, לא מטמון ענן. זמינות לחץ/טמפרטורה דורשת תחנת שטיפה, מצב שטיפה ידנית או משולבת מוכר, 4:6 בערך 1–3, SmartHost=0 ו-customizedCleaning כבוי במפורש. אין תמיכה בשאיבה בלבד או sweep-then-mop בהגדרות אלה. כל שלוש הכתיבות כפופות לשער הפעילות/פקודות הקיים; אין שינוי אוטומטי של מצב הניקוי או פרופילי חדרים.
- הכתיבה היא למאפיין אחד בלבד. `GuardedStation` משמש גם ללחץ ולטמפרטורת מגב ושומר SHA-256 של מצב הניקוי המשולב ותלויות המגב. מגבלת טעינה משתמשת באותו מסלול לאימות ערך שלם מדויק ללא תלויות נוספות, ואינה משנה חלונות טעינה. קריאה חסרה או תלויות סותרות אינן מאשרות את התוצאה. אין כתיבה אטומית מול האפליקציה המקורית ואין שחזור אוטומטי. אין לשנמך מנוע עם הוכחת פקודה חדשה הממתינה לבירור.
- ב-`GET /diagnostics/hardware` הקריאה האופציונלית של `routeProbe.aiObstacleMask` (4:22) ו-`mopPressureRaw`, `mopTemperatureRaw`, `batteryChargeLimitRaw` אינה מחליפה את דגימת הבסיס. הדוח מציג ביט 2048 של המסכה לקריאה בלבד; ערך ביט 0 אינו מוכיח תמיכה או אי-תמיכה, וערך 1 אינו הוכחה שהכתיבה נתמכת. אין כתיבת AI mask בסבב זה. הימנעות מנוזלים דורשת מסכה שלמה תקינה, תצפיות 4:22 ו-4:50 טריות וקוד מוכר ללא מפתח סותר.
- מקורות: [profile נעול](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/profile/table.rs), [Tasshack types](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/types.py), [Tasshack select](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/select.py), [AI codec נעול](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/codec/ai_obstacle.rs). אימות חומרה נדרש בכל דגם וקושחה; אין הנחה שהיכולות זמינות ב-L20/X40.

### תיקון קריאת שעות שקט ושמירת תצוגת המפה

- DND: קריאה טרייה של שבעת המאפיינים הממופים ללא סינון `caps.present` הראשוני, תוך שימוש במפענח התגובות של discovery בספרייה הנעולה. תוצאת שגיאה ללא מזהה מאפיין אינה מפילה ערכים מזוהים תקינים; תשובת הצלחה ללא זהות חד-משמעית נדחית. קריאות אחרות אינן משתמשות במפענח זה. מחרוזת ריקה מדווחת ב־5:4 מפוענחת כרשימה ריקה, כמו ב־Tasshack; חוסר דיווח, null או JSON פגום אינם רשימה ריקה. אותה נורמליזציה משמשת להקרנה, הכנה ואימות, כולל שחזור יומן.
- `deviceSettings.dndReadUnavailable` אופציונלי (מנועים ישנים אינם שולחים אותו); true מציין שאין תצפית תקינה ועדכנית שניתן לערוך. אינו מוכיח חוסר תמיכה. אין הרשאת כתיבה בעקבות הדגל. `GET /api/v1/diagnostics` כולל `dndProbe` עם סטטוס `valid`/`invalid`/`missing`/`stale` לכל מאפיין, ללא ערכי שעות או רשימת המשימות.
- העדפת תצוגת מפה היא זום, סיבוב והיסט במסך HomeHub בלבד. `serde_json` משתמש ב־`float_roundtrip` כדי לשמר מספרי binary64 לאורך קריאה, שמירה ותשובה. אימות הלקוח נשאר מדויק, לרבות `changedAt`; כשל HTTP מציג קוד ושגיאת אחסון מתועדת ללא נתיבים פרטיים. אין שינוי במפה בשואב או במנגנון נעילה.
- מקורות: [serde_json issue 707](https://github.com/serde-rs/json/issues/707), [DND parser של Tasshack](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py), [discovery הנעול](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/discovery.rs).

### בחירת פרוטוקול שעות שקט לפי תצפית תקינה (2026-12-15)

- אבחון r2253w (4.3.6_1639) ו־r2416c (4.3.9_1771) מציג 5:1–3 תקינים ו־5:4 לא תקין. הערך הגולמי של 5:4 לא נכלל באבחון, ולכן אין להסיק את צורתו. עצם נוכחות 5:4 אינה מוכיחה תמיכה ברשימת חלונות שניתנת לעריכה.
- רשימת 5:4 תקינה (כולל ריקה, שבועית או מושבתת) מקבלת עדיפות. כאשר הרשימה אינה שמישה ושלושת מאפייני החלון הרגיל נקראו ותקינים, מוצג `dndSchedule.source=legacy` והכתיבות הן רק ל־5:1, 5:2 או 5:3 לפי הפקודה. אין אתחול או דריסה של 5:4 בלתי תקין, ואין יצירה/מחיקה של חלונות במקרה זה. בשואב שזוהה כתומך ברשימה, תשובה חסרה ל־5:4 בזמן preflight אינה היתר לעבור פרוטוקול; נדרשת תצפית ישירה.
- מדיניות 28:14–16 תלויה בחלון פעיל ותקין ובערך בינארי טרי של כל מאפיין בנפרד. באבחון L20 שלוש הקריאות חסרות, באבחון X40 שלושתן תקינות. מצב מופעל בפועל ותוצאת כתיבה דורשים אימות חומרה.
- `dndProbe.selectedSource` מציין `legacy`, `task` או `unavailable` לאחר בחירת המקור ובדיקת הטריות. `taskListShape` מבחין בין רשימה שמישה, מגבלות רשימה, מערך לא מפוענח, אובייקט, null, scalar, טקסט בלתי תקין, תצפית חסרה או מיושנת. אין ייצוא של תוכן החלונות. חוזה `deviceSettings` לא השתנה.


### Release identification and DND presentation diagnostics (0.2.11)

- `engineVersion` identifies the bridge release (0.2.11 for this update); the settings screen displays the web release independently and reports mismatches without changing robot capabilities or permissions.
- `GET /api/v1/diagnostics` additionally exposes `dndPresentation`: `scheduleSource` (legacy/task/null), `taskListAvailable`, `emptyTaskListAvailable`, `unavailable` (`notReported`, `stale`, `unreadable` or null), and `disableResumeAvailable`, `disableEmptyAvailable`, `reduceVolumeAvailable`. These describe the published device snapshot, not the raw property probe. A false-valued policy is still available. No times, revisions, credentials or task contents are exported by this summary. Compare with `dndProbe.selectedSource` to isolate a publication failure from a client rendering failure. This is additive; API version and DND writes are unchanged.

## Native water-system and dock maintenance

The Settings and Dock station pages expose the engine's optional
`stationMaintenance` array: `[{kind:"drainRobotWater"|"cleanStation",available:boolean}]`.
An older engine or an unknown model advertises no action. These are momentary
commands, not persisted settings and not replacements for existing work.

- L20 Ultra (`dreame.vacuum.r2253w`): `{"kind":"drainRobotWater"}` uses
  `StationOp::DrainCleanWaterTank` (4.a4 with 4.10 = `"9,1"`).
- X40 Ultra (`dreame.vacuum.r2416c`): `{"kind":"cleanStation"}` uses
  `StationOp::WashboardSelfClean` (4.a4 with 4.10 = `"5,1"`).

Source evidence: [pinned station operation codec](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/codec/station.rs),
[pinned action encoder](https://github.com/rrgmc/dreame-control/blob/80006628fdbaa9b379454ff8c9365bd3e05cc5d1/crates/dreame-model/src/commands.rs),
[Tasshack native operation implementations](https://github.com/Tasshack/dreame-vacuum/blob/master/custom_components/dreame_vacuum/dreame/device.py)
(`start_draining(True)` and `start_station_cleaning`). The native app feature
was reported by the owner for these two models; the pinned library's static
capability table does not include them. Do not infer support for other models
from generic self-washing capability. Firmware <= 1037 or an unparseable
firmware version is excluded: the library's legacy argumentless action would
not identify the selected maintenance operation. 7,1 means a different
base/plumbing drainage action and is deliberately not used.

Each request follows the existing device-scoped command gate, navigation
interlocks and exclusion/coordination authorization. The fresh preflight
requires a confirmed docked and idle robot (task completed, charging, station
idle, no pause, no active reported faults, battery 20–100%, auto-empty inactive). A post-job code 68 from an otherwise ready self-wash dock does not block drainage. Actual error state still blocks. The drainage reading must be valid and inactive whenever the property is known.
`interrupt:true` is rejected. The UI's availability is not authority and
expires with readiness telemetry. If readiness drops while the confirmation is
open, a new confirmation is required. Maintenance is reported as station activity
from state/task or the drainage property 4.60, with no synthetic timer, no
multi-command emulation and no automatic retry. Generic cancellation is not
offered during water maintenance. A vendor ACK is an accepted request, not a
verified finished cycle. The device firmware manages water and movement.

Hardware acceptance (still required): start with each model confirmed idle
and docked, observe its original app's matching function, then use HomeHub in
a supervised test. Confirm the L20 drains its robot tank, not the station
plumbing; confirm the X40 leaves the station and that water is dispensed and
pumped out as intended. Check state reporting during and after the cycle,
normal controls inhibited while active, and no action on the other model.
Do not repeat an uncertain command until the device has been inspected.
