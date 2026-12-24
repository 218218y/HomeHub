# HomeHub

מרכז בית חכם מקומי ל־Windows x64, עם מצלמות, Dreame, מזגנים, תאורה, Switcher ו־AirCare. לכל רכיב תהליך, גרסת קוד ונתונים משלו. מסך הבית מגיע משרת עצמאי ב־[127.0.0.1:38732](http://127.0.0.1:38732/).

## התקנה והפעלה

לבניית גרסת בדיקה מהמקור, הפעילו `Build-HomeHub.cmd`. בסיום תיפתח תיקיית ההפצה עם המתקין וה־ZIP לעדכון. [מדריך בנייה וקבלה](docs/acceptance.md)

לבניית קובצי האתר הסטטי לקלאוד בנפרד, הגדירו (לפי הצורך) `config/cloud-web.local.json` והפעילו `scripts\Build-CloudWeb.bat`. הפלט להעלאה בלבד נמצא ב־`dist/`. להעלאה אוטומטית ל־Cloudflare Pages השתמשו ב־`scripts\Deploy-CloudWeb.bat`. האתר פותח את השער המקומי במחשב, או מרחוק את שער מחשב הבית דרך Tailscale, באותה כתובת. [מדריך אתר קלאוד](docs/cloud-web.md) · [גישה מרחוק](docs/tailnet.md). בעדכון לשער עם שני מאזינים: קודם מעדכנים את Platform, ורק אחר כך את האתר; כל מכשיר מתחבר מחדש פעם אחת.

פתחו את HomeHub-Setup.exe, השאירו את כל הרכיבים מסומנים, והפעילו את HomeHub מקיצור הדרך בשולחן העבודה. כברירת מחדל קיצור הדרך פותח את האתר כשהוא עונה, ואחרת את מסך הבית המקומי. [מה קיצור הדרך פותח](docs/operations.md#מה-קיצור-הדרך-פותח). HomeHub-Updater.exe זמין בתוך ההתקנה או בתיקיית ההפצה המחולצת. במחשב שמריץ שירותים מההתקנה הישנה, התחילו ב־[מדריך המעבר](docs/operations.md#מעבר-מההתקנה-הקיימת).

| פקודה | פעולה |
| --- | --- |
| `scripts\Build-CloudWeb.bat` | בניית אתר הקלאוד הסטטי בלבד, ללא התקנה או העלאה |
| `Install.cmd` | התקנת כל הרכיבים מהחבילות הזמינות |
| `Install.cmd hub` | התקנת מסך הבית בלבד. אפשר להחליף את `hub` בשם רכיב אחר |
| `Start.cmd` | הפעלת מנהל הרכיבים ופתיחת האתר או מסך הבית, בדיוק כמו קיצור הדרך |
| `Update.cmd` | תפריט עדכון לפי מספר או שם רכיב |
| `Update.cmd switcher` | בנייה ועדכון של Switcher, או התקנת חבילת עדכון בהפצה |
| `Update.cmd changed` | זיהוי ועדכון אוטומטי של הרכיבים שהשתנו בעץ הפיתוח |
| `Manage.cmd doctor` | אבחון פורטים, התקנות, מסדי נתונים ומשימות אתחול |
| `Manage.cmd status` | מצב נוכחי, תהליכים וגרסאות |
| `Manage.cmd open-target` | מה קיצור הדרך פותח במחשב זה ולמה. `local`, `site` או `auto` אחרי הפקודה מצמידים בחירה |
| `Manage.cmd faults` | חיפוש תקלות תחזוקה לפי המזהה שמופיע במסך הניהול |
| `Manage.cmd log` | [יומן הפעילות](docs/activity-log.md) של כל הרכיבים. `Manage.cmd trace ID` מציג פעולה אחת לכל אורכה |
| `Manage.cmd transfer-export all DESTINATION` | ייצוא מוצפן של מכשירים והגדרות למחשב נוסף (ללא החלפת גרסאות) |
| `Manage.cmd transfer-import ARCHIVE` | ייבוא העברת מכשירים, הצגת הרכיבים ואישור החלה |
| `Manage.cmd backup all` | גיבוי נתוני כל הרכיבים המותקנים |
| `Manage.cmd backup-portable all` | גיבוי נתונים עם חבילות הקוד הפעילות |
| `Manage.cmd backup-export ID PATH` | ייצוא גיבוי לקובץ `.hhbackup` מוצפן |
| `Manage.cmd backup-import ARCHIVE` | אימות וייבוא גיבוי מוצפן לקראת שחזור |
| `Manage.cmd rollback switcher` | חזרה לגרסה ולעותק הנתונים הקודמים של Switcher |
| `Manage.cmd switcher-network` | אימות או יצירה של הכלל הקבוע לגילוי Switcher ברשת הפרטית |

[מדריך תפעול ופיתוח](docs/operations.md) · [גישה ברשת המקומית](docs/lan.md) · [חוזה API](docs/api.md) · [דוח אימות](docs/verification.md)

## מבנה

- `hub/` מכיל את מסך הבית ומסך הניהול.
- `apps/` מכיל את ששת היישומים והיסטוריית המקור שלהם.
- `platform/` מנהל תהליכים, גרסאות, גיבוי ושחזור.
- `shared/python/local_home/` הוא מקור חבילת התזמונים המשותפת למזגנים ולתאורה.
- `config/apps.json` מגדיר פורטים, נקודות כניסה, בריאות ותלויות.
- `scripts/` מכיל את פקודות ההתקנה, הבנייה, העדכון וההפצה.
- `windows/` מכיל את תוכנות ההתקנה, ההפעלה והעדכון ל־Windows.

## Source development (DEV)

Run `Dev.cmd aircare` (or `Dev.cmd all`) to preview source UI changes with Vite and isolated demo data without building an installer. Run `Dev.cmd lighting --mode sandbox` to use the source Lighting server with an isolated database and simulated lamp. See [development guide](docs/development.md) for commands, scope, safety and verification.

לגישה פרטית מחוץ לבית באמצעות Tailscale במחשב אחד (פיילוט מותנה באימות): [מדריך גישה פרטית](docs/tailnet.md). מצב זה אינו מופעל כברירת מחדל ואינו משנה את האתר הציבורי.
