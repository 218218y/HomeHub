# HomeHub — פיילוט גישה פרטית דרך Tailscale (מחשב אחד)

## גבולות ההפעלה

מצב `tailnet` הוא מצב בחירה מפורש של שער ה־HTTPS הקיים, לא שרת חדש ולא מנגנון בעלות על מכשירים. הוא מיועד למחשב Windows אחד שכבר מפעיל את המכשירים בבטחה. כל ששת היישומים המורשים, ה־API והזרמת המדיה משתמשים בנתיבים ובמדיניות HomeHub הקיימים. מצב צפייה/שליטה וחשבון HomeHub נדרשים גם לאחר אימות הרשת הפרטית. לא ניתן לנהל חשבונות, גיבויים או הצטרפות מכשירים מרחוק באמצעות הרחבה זו.

בשלב זה יש **מאזין HTTPS אחד**: בחירת tailnet מחליפה את שער LAN/this-pc הקודם. אתר Cloudflare הקיים אינו הופך אוטומטית לאתר Tailscale, ואינו אמור להטמיע את כתובת tailnet. פתחו את הכתובת הפרטית ישירות בדפדפן, גם בבית. הממשק המקומי הרגיל ב־loopback ומנועי המכשירים אינם משתנים. אם Tailscale אינו זמין, השער אינו נופל אוטומטית למצב LAN או HTTP; השתמשו בממשק המקומי במחשב. לחזרה לשער הקודם, ראו להלן. לא נבדק עדיין פיילוט חי ב־Windows או בטלפון; אין להפעיל על יותר ממחשב אחד מול אותם מכשירים עד אימות הבעלות ב־Cluster.

## תנאי סף ואבטחה

1. החילו את השדרוג, העבירו CI מלא, בנו ועדכנו Platform ב־Windows, ואמתו שהממשק המקומי עובד. שמרו גיבוי של `lan.json` הקיים ונתוני ההתקנה. השתמשו בכלי ההגדרה מאותו עץ מקור שנבנה, ובגרסת Node הנדרשת לפרויקט.
2. התקינו Tailscale ממקור רשמי במחשב ובמכשירי הלקוח, הפעילו MagicDNS ו־HTTPS Certificates. השתמשו בשמות שאינם חושפים מידע אישי: שם התעודה מתפרסם ב־Certificate Transparency. אמתו את כתובת ה־IPv4, השם המלא והמתאם של המחשב מתוך Tailscale ו־Windows. לדוגמה, `tailscale ip -4`, `tailscale status`, ו־`Get-NetIPAddress -AddressFamily IPv4`. אין להסיק שכתובת CGNAT לבדה מוכיחה זהות Tailscale.
3. הגדירו Grants/ACL ב־Tailscale רק למכשירי הלקוח המורשים ולכתובת המחשב ולפורט השער שבחרתם. בדקו שאין כלל אחר המתיר גישה רחבה יותר (כללים מתירים מצטברים). אין להשתמש ב־Funnel, ב־Serve/reverse proxy שמסתיר את כתובת הלקוח, ב־port forwarding בנתב, או בפתיחת פורטי המנועים. אין לשנות את תשתית הסינון של הדפדפן/הרשת.
4. בחומת האש של Windows נדרש כלל inbound מוגבל למתאם Tailscale המאומת, לכתובת המקומית, לפורט TCP של השער ולכתובות הלקוחות המדויקות. ודאו שמדיניות ברירת המחדל חוסמת חיבורים נכנסים ושאין כלל מתיר רחב (למשל כלל ישן של Node או של השער) העוקף את ההגבלה. כלי HomeHub אינו יוצר או משנה כללי חומת אש או מדיניות Tailscale. אין להמשיך אם לא אומתו הכללים בפועל. כתובות peer מותרות מוגדרות גם בתוך HomeHub, אך אינן תחליף לבקרת הרשת ולמפתח הגישה.
5. ודאו שחשבון HomeHub מוגבל ליישומים ולתפקיד הדרוש בלבד באמצעות `Manage.cmd lan-account list`. לחשבון צפייה אין להוסיף פקודות שליטה. אל תעתיקו את קובץ החשבונות או מפתחות בין מחשבים.

## הגדרה מפורשת (דוגמה בלבד, החליפו את כל הערכים)

הפקודה הבאה ב־PowerShell משתמשת בתיקיית הנתונים הקיימת של HomeHub. השתמשו בחשבון Windows המתאים; יש לוודא ACL המגבילה קריאה של המפתח הפרטי לחשבון השירות/המשתמש המורשה ולמנהלים מורשים בלבד. אין לשמור PEM או מפתחות במקור, ב־Git, ב־Cloudflare, ב־Supabase או בתיקיית שיתוף. בדקו את הפלט של כל פקודה לפני המשך.

```powershell
$data = if ($env:HOMEHUB_DATA) { $env:HOMEHUB_DATA } else { Join-Path $env:LOCALAPPDATA 'HomeHub' }
$name = 'homehub.example-tailnet.ts.net' # שם Tailscale האמיתי
if (!(Test-Path -LiteralPath $data -PathType Container)) { throw 'HomeHub data directory missing' }
if ((Test-Path -LiteralPath (Join-Path $data 'tailnet-cert.pem')) -or (Test-Path -LiteralPath (Join-Path $data 'tailnet-key.pem'))) { throw 'Existing tailnet PEM; inspect before renewal' }
tailscale cert "--cert-file=$(Join-Path $data 'tailnet-cert.pem')" "--key-file=$(Join-Path $data 'tailnet-key.pem')" $name
if ($LASTEXITCODE -ne 0) { throw 'Certificate issuance failed' }
```

מתיקיית המקור (לא פקודה להפעלה אוטומטית):

```powershell
.\Configure-Tailnet.bat --replace-gateway 100.80.1.20 homehub.example-tailnet.ts.net 38739 "Tailscale" 100.80.1.21 100.80.1.22
```

הדוגמה אינה כתובת אמיתית של ביתכם. החליפו בכתובות Tailscale המדויקות של השרת והלקוחות; שם המתאם חייב להיות השם ש־Node רואה ב־`os.networkInterfaces()` (ניתן לבדוק ב־`node -e "console.log(require('node:os').networkInterfaces())"` מקומית, לא לשתף את הפלט). הכלי דוחה CIDR רחב, כתובות שמורות, מתאם שגוי, שם לא תקני, פורט מנוע מתנגש כולל הגדרות `homehub.json`, ותעודה חסרה/לא תקינה/לא מעוגנת בשורש ציבורי. הוא יוצר גיבוי ייחודי `lan-before-tailnet-*.json` לפני החלפת `lan.json` בכתיבה אטומית; אין שינוי בקובצי LAN PEM. דוגמת JSON לא פעילה נמצאת ב־`config/lan-tailnet.example.json`.

המתינו למחזור בדיקת השער ובדקו `Manage.cmd lan-status`: `enabled`, `listening`, `scope: tailnet`, `certificateSource: tailscale` ותאריך התפוגה. התחברו ל־`https://<machine>.<tailnet>.ts.net:38739/` ישירות מהלקוח המורשה עם חשבון HomeHub. הכתובת היא אותו מקור לכל האפליקציות. מקור HTTPS חדש מחייב התחברות מחדש והעדפות דפדפן נפרדות; אין להעתיק עוגיות או localStorage. בדקו עם חשבון view ועם control. כתובת שמורה, מתאם שאינו זמין, כתובת לקוח שלא אושרה או Origin שגוי אינם גורמים למעבר לשער פתוח.

## חידוש תעודה ונסיגה

תעודת Tailscale שנכתבת לקבצים דורשת חידוש יזום; השדרוג **לא** מתקין משימת חידוש. בדקו `certificateExpiresAt` ו־`certificateExpiresSoon` ב־`lan-status`. לפני פקיעה יש לחדש באמצעות `tailscale cert` (הנחיות ספק וקצב הנפקה), לתיקייה פרטית עם ACL, לאמת את זוג הקבצים, ולפרסם את הזוג באותם שמות. אם רוצים החלפה בלי חלון ביניים, עצרו את HomeHub במהלך ההחלפה. בעת חידוש חי השער שומר הקשר TLS תקין קודם כאשר זוג הקבצים זמנית בלתי תואם; לא נשמר הקשר שפג תוקפו מעבר למחזור הפיקוח. אם הוחלף מקור התעודה או גבול האמון, השער הקודם נסגר לפני ניסיון פתיחת החדש. אין לדלג על בדיקות TLS או לייבא CA לא מוכר.

לחזרה: עצרו HomeHub באופן מסודר, שחזרו את העותק `lan-before-tailnet-*.json` שנוצר לפני ההחלפה (או הגדירו `{"enabled":false}` אם לא היה שער), הסירו את כלל חומת האש/Grant שנוסף לצורך הפיילוט אם לא נדרש, והפעילו מחדש. אמתו את השער הקודם ואת הממשק המקומי. אין צורך להנפיק מחדש תעודת LAN או למחוק את החשבונות. אין לשחזר `lan.json` ממחשב אחר ללא בדיקת כתובות והרשאות. גיבוי HomeHub נייד אינו מעתיק את המפתחות או את הרשאות הגישה לשער.

## שער קבלה לפני שימוש קבוע

- Windows ו־CI מלא כולל הבנייה הנעולה; אימות חומת אש ו־Grants באמצעות לקוח מותר ולקוח אסור, כולל ניסיונות גישה גם ברשת הפיזית ומחוץ ל־Tailscale. בדקו שפורטי המנועים אינם נגישים.
- התחברות ויציאה, ביטול הרשאה בזמן שידור, הגבלת view/control, כניסה לכל האפליקציות, קיצורים, ניווט, שידור חי, איכות, דיבור, ניגון הקלטות והורדה במחשב ובטלפון. בדקו Edge ולקוח ברשת סלולרית, כולל מעבר Wi-Fi/סלולר; מדדו latency, throughput ו־direct/relay. אין להציג הצלחה אם תוצאת פקודה אינה ידועה.
- עצירת Tailscale/ניתוק המתאם, הפעלה מחדש, שינוי כתובת או רשימת peer, פקיעת תעודה/כשל בחידוש, חזרה להגדרה הקודמת; ודאו שאין fallback ל־HTTP או פרסום ציבורי, והממשק המקומי ממשיך לפעול.
- לפני הרחבה למספר מחשבים נדרשת הסמכת בעלות חומרה נפרדת לכל יישום, כולל מניעת split-brain, כשל לפני/אחרי שליחה ומסירת ביצוע. Tailscale אינו מנגנון Cluster ולא מספק בדיוק־פעם פיזי.

מקורות ספק שנבדקו: [Tailscale HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates), [CLI](https://tailscale.com/docs/reference/tailscale-cli), [Grants](https://tailscale.com/docs/features/access-control/grants), [כתובות שמורות](https://tailscale.com/docs/reference/reserved-ip-addresses), [IP pool](https://tailscale.com/docs/reference/ip-pool), [CGNAT](https://tailscale.com/docs/concepts/tailscale-ip-addresses).
