# חוזה HomeHub מקומי, גרסה 1

בסיס השירות הוא `http://127.0.0.1:38732`. כל התשובות הן JSON אלא אם מצוין אחרת.

| שיטה ונתיב | תוצאה |
| --- | --- |
| `GET /health` | זהות שרת הבית, גרסה ומזהה התהליך |
| `GET /api/v1/system/apps` | מזהים, תוויות וכתובות יישומים |
| `GET /api/v1/system/status` | מצב רכיבים, פורט, PID, גרסאות פעילות וקודמות, מועד הפעלה ובדיקה אחרונה, מצב רצוי ותלות go2rtc |
| `GET /api/v1/system/events` | עד 150 פעולות תפעוליות אחרונות |
| `GET /api/v1/system/support` | דוח מצונזר עם בריאות, גרסאות ואירועי תהליך |
| `GET /api/v1/system/backups` | מזהי גיבויים ורכיבים הכלולים בהם |
| `GET /api/v1/system/operations[/{id}]` | מצב משימת תחזוקה או רשימת משימות אחרונות |
| `POST /api/v1/system/apps/{id}/{action}` | `start`, `stop`, `restart` או `rollback` עבור יישום |
| `POST /api/v1/system/backups` | יצירת גיבוי |
| `POST /api/v1/system/backups/{backupId}/{id}/restore` | שחזור יישום מהגיבוי שנבחר |

מערך `apps` מזוהה באמצעות `apiVersion: 1`. ערכי `status` הם `ready`, `degraded`, `starting`, `retrying`, `stopped`, `maintenance`, `conflict`, `missing` ו־`invalid`. `liveness` מתאר תגובה של המנוע, `readiness` מתאר מוכנות לשימוש, ו־`recovery` מציין מספר כשלי הפעלה ואת מועד הניסיון הבא. שדות אלה עשויים להיות ריקים. `active` ו־`previous` כוללים גרסה, מזהה בנייה, commit, האם מקור הבנייה כלל שינויים מקומיים ותאריך בנייה. למצלמות נוסף `dependency` עבור go2rtc.

POST דורש כותרת `Origin` תואמת ואת הכותרת `X-HomeHub-Client: management`. שרת הבית מאזין ב־loopback ובודק את `Host` ואת הקשר הבקשה בדפדפן. פעולות תחזוקה מורחבות זמינות רק למפעיל המקומי דרך Windows Named Pipe עם אסימון שמור בתיקיית הנתונים. שגיאות פעולות בממשק מוחזרות כ־503 ומופיעות ביומן לפי סוג הפעולה.

הוסיפו `Prefer: respond-async` ל־POST כדי לקבל `202 Accepted`, מזהה פעולה וכותרת `Location`. התשובה מנקודת המעקב כוללת מצב `queued`, `running`, `completed`, `failed` או `interrupted`. בקשות קיימות ללא הכותרת ממשיכות להמתין לתוצאה.

גישה למכשירים עוברת דרך השרתים הייעודיים. שילוב מקומי יכול להשתמש בממשק המרכזי כדי לגלות שירותים ולקרוא את מצבם. בשער הרשת, `GET /api/v1/status` מחזיר את האפליקציות המותרות לחשבון, ונתיבי `/apps/{id}/…` משמשים את ממשקי הדפדפן עם הרשאות מתאימות. [הגדרת שער HTTPS והרשאות](lan.md)
