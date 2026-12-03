# דוח מסירה · סביבת DEV

קומיט בסיס `99111313884443de156ce5f5dc421da854bcc42e`. הבדיקות המקומיות בוצעו ב־Windows עם Node 24.22.3, Python 3.14.10 ו־Edge 158. הפקודות check ו־verify עברו גם ב־Node 22.12.0. מסלול ההפצה ו־CI משתמשים בגרסאות המוצמדות לפרויקט. דוחות האיכות משויכים לגיבוב המדויק של הקומיט ב־[Windows quality](https://github.com/218218y/HomeHub/actions/workflows/windows-quality.yml).

## רכיבים

| רכיב | ממשק בדפדפן | שרת מקור | חומרה ומדיה |
| --- | --- | --- | --- |
| Hub | Mock, בית, ניהול וניווט | Vite ותבניות Hub, נתוני ניהול מדומים | RPC וסביבת ניהול ניסיונית טרם נבדקו |
| Lighting | Mock ו־Sandbox | FastAPI, בקר, אימות קריאה, SQLite ותזמונים מול מתאם מדומה | מנורה אמיתית NOT QUALIFIED |
| AirCare | Mock, כולל מבחן React Fast Refresh | נוסף נתיב מפורש לכספת, עם בדיקת בחירת הנתיב ותאימות Pilot | ענן וציוד NOT QUALIFIED |
| Climate | Mock | Sandbox טרם מומש | ציוד NOT QUALIFIED |
| Switcher | Mock | Sandbox טרם מומש | UDP ותזמוני התקן NOT QUALIFIED |
| Dreame | Mock | Sandbox של Rust טרם מומש | חשבון, מפות והתקן NOT QUALIFIED |
| Camera | Mock, כולל פתיחת הקלטות | תבניות ונכסי מקור | Node/Go, go2rtc, וידאו ו־VLC ב־DEV NOT QUALIFIED |

נמצא מצביע Platform פעיל ורשומות לדורות פעילים בכל שבעת הרכיבים בהתקנה המקומית. זו תצפית על הגדרות ההתקנה. כשירות חומרה והעברת בעלות יידרשו לפני הפעלה חיה.

## בדיקות קבלה

| מזהים | תוצאה |
| --- | --- |
| D01 | PASS לתהליך שחזור חבילות חוזר ב־Windows. ב־10 הפעלות חמות של Hub Mock נמדדו 751–978 מ״ש. ב־10 הפעלות של Hub ו־Lighting Sandbox נמדדו 3.67–4.42 שניות עד למוכנות. |
| D02–D03 | PASS ב־Edge ל־TSX, CSS, רכיב משותף והתאוששות משגיאת TSX. |
| D04 | PASS ל־Python של Lighting. שרתי המקור האחרים NOT RUN. |
| D05 | NOT RUN להרצת מנועי Rust, Go ו־C++ מתוך DEV. |
| D06 | PASS ל־CSS כאשר PID של Lighting נשמר. |
| D07 | PASS ל־Lighting Sandbox ב־HTTP וב־WebSocket. שוויון API מלא מול חבילה ולכל הרכיבים NOT RUN. |
| D08 | PASS לממשקי Mock מול יעדי הבדיקה ול־Lighting מול מתאם מקומי. אימות תעבורה ממושך NOT RUN. |
| D09 | PASS לדחיית התנגשויות בהקצאה עם פורטי התקנה ולכשל של מאזין תפוס. |
| D10 | PASS לגישה ישירה חסומה לשרת Lighting, Origin זר ו־cookie של חבילת הייצור. |
| D11 | PASS לניסיון קריאת קובץ Git דרך Vite. בדיקת חשיפה מקיפה של כל הנתיבים וההרשאות ב־Windows NOT RUN. |
| D12 | PASS ל־SQLite של Lighting, כולל תוכן עסקי וגיבוב ה־snapshot. יתר הרכיבים NOT RUN. |
| D13 | נתיב הכספת של AirCare נבדק. העברת DPAPI וביטול הרשאות ב־Live NOT RUN. |
| D14–D15 | BLOCKED להפעלה אמיתית עד מימוש lease, זיהוי בעלים ושחזור במפקח. |
| D16 | השגיאה ב־Python חסמה את ה־API, ולאחר תיקון נדרשה עוגיית אתחול חדשה. תרחישי timeout באמצע פקודת חומרה NOT RUN. |
| D17 | מתזמן Lighting עובד על נתוני Sandbox. תיאום תזמונים בין בעלים וציוד NOT RUN. |
| D18–D19 | NOT RUN ל־Camera/VLC ול־Dreame בפיתוח מול חומרה. |
| D20 | PASS לפקודה וקריאה חוזרת של Lighting Sandbox. שלושת שרתי Python האחרים וחומרה אמיתית NOT RUN. |
| D21 | PASS לניווט Hub ב־DEV ולחסימת פעולות ניהול ב־Mock. ניהול מול Platform ניסיוני NOT RUN. |
| D22 | PASS לניסיון הפעלה כפולה, לשחזור אחרי הפסקת תהליך הבדיקה ולהפעלה משני עותקי מקור עם פורטים נפרדים. מחזור PID NOT RUN. |
| D23 | PASS לסגירת הממשק, שרת Lighting וערוץ הבקרה בבדיקות. |
| D24 | NOT RUN ל־Live. |
| D25 | נעילה משותפת לסקריפטי הבנייה, הבדיקות ו־Dev.cmd. נוסתה בניית ממשק ונחסמה בזמן DEV. הפעלה ישירה של npm באותו checkout מחייבת לעצור DEV. |
| D26 | BLOCKED עד מימוש lease. |
| D27–D28 | בדיקות בניית frontend ונסיגות קיימות ב־CI. בנייה, התקנה ושדרוג של החבילה החדשה NOT RUN. |
| D29 | NOT RUN ל־soak, שינה וחידוש רשת. |
| D30 | PASS לפתיחת שבעת הממשקים ולניווט ב־Edge. |

## החלטות ותאימות

- נתיבי המקור ופורטי DEV נמצאים ב־`scripts/dev/workspaces.json` ונבדקים מול `config/apps.json` ומרשם ההתקנה הפעילה. כך תיאור הפיתוח נשאר מחוץ למניפסט שמופץ.
- רכיבי React הופרדו מנקודות ה־mount וה־hydrate. מסלולי הבנייה ממשיכים להשתמש באותם רכיבים ובאותן כתובות מוצר.
- אתחול ה־cookie של Lighting משתמש במסלול ה־HTML הקיים של FastAPI. Vite מגיש את HTML המקור, מעביר את ה־cookie המקומי ומנתב HTTP ו־WebSocket לשרת Python המבודד.
- `Dev.cmd` שומר על ברירת המחדל Mock. Sandbox לכל יתר הרכיבים, Live וייבוא נתוני התקנה דורשים מסלולי הסמכה נפרדים. הוראות שימוש, עצירה, התאוששות וגיבוי נמצאות ב־[מדריך הפיתוח](development.md).
