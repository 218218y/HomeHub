# תעודת HTTPS ציבורית ל־HomeHub ב־Windows (Let's Encrypt DNS-01)

## תחום השדרוג

האתר הקיים `https://home.bargig-furniture.com` נשאר ב־Cloudflare Pages. כל שער מקבל תעודה נפרדת לשם שלו (ללא פורט בשם התעודה): `home-lan.bargig-furniture.com` לשער המקומי (ברירת המחדל), ו־`home-remote.bargig-furniture.com` לשער המרוחק דרך Tailscale (`-Gateway remote`, ראו להלן). הפרקים 1–6 מתארים את השער המקומי. השער נשאר במצב `this-pc` ומאזין ב־`127.0.0.1:38739`; אין Tunnel, רשומת A ציבורית, פתיחת פורט או CA פרטי. מקימים תחילה מחשב אחד בלבד. כל מחשב עצמאי זקוק למפתח ותעודה משלו; אין להפיץ מפתח או טוקן בין מחשבים. לניהול מרכזי בעתיד יש להגדיר שער אחד ו־DNS פנימי בהתאם ל־cloud-web.md.

## 1. הכנת Windows

חלצו את התיקון לתיקיית המקור. בנו באמצעות `Build-HomeHub.cmd` והתקינו/עדכנו את Windows באמצעות ההפצה שנוצרה, כדי שה־Platform יכיר `tlsSource: "acme"`. אין שינוי בנכסי Cloudflare ולכן לא נדרשת העלאת האתר מחדש. הקיצורים החדשים מופעלים מתיקיית המקור ומצריכים Node.js מתאים לפרויקט. הם אינם עדיין אשף מובנה במתקין. השתמשו באותו חשבון Windows שבו HomeHub פועל, גם בעת אישור UAC. הגרסה של הקיצור היא ל־Windows x64 (לא x86/ARM64).

## 2. הרשאת DNS ייעודית (פעולה חד פעמית)

ב־https://dash.cloudflare.com/profile/api-tokens בחרו Create Token > Create Custom Token. שם לדוגמה `HomeHub ACME DNS`. Permissions: Zone / DNS / Edit וגם Zone / Zone / Read. Zone Resources: Include / Specific zone / `bargig-furniture.com`. לא נדרש Global API Key, לא הרשאת Pages, לא Worker ולא הרשאות לכל האתרים. הטוקן הקיים של Wrangler להעלאת Pages אינו מנגנון החידוש של win-acme. אם כבר יש טוקן DNS קיים עם אותן הרשאות, אפשר להשתמש בו. הטוקן מוזן ישירות ב־win-acme במחשב; אין לשים אותו בקוד, ב־BAT, בשורת פקודה, בקובץ JSON, באתר או בצ'אט.

ההמלצה היא להתחיל בהרשאה לאזור יחיד. תיעוד ישן של win-acme מזהיר שבחלק מהסביבות חיפוש zones באמצעות API נכשל בהגבלה לאזור יחיד; קוד התוסף שנבדק (v2.4.1) מונה את האזורים שה־API מחזיר. אם האימות נכשל ב־No zones, בדקו שהאזור הנכון מופיע, ושהטוקן כולל Zone Read וגם DNS Edit. אל תרחיבו אוטומטית את ההרשאות לכל האתרים; נדרש לבדוק חלופת האצלת `_acme-challenge` לאזור DNS ייעודי אם באמת קיימת מגבלה זו. גם טוקן לאזור אחד נותן יכולת שינוי DNS בכל אותו אזור, לרבות דומיינים אחרים בו: יש לשמור אותו במחשב המנפיק בלבד. אין לפרסם את המפתח או את הטוקן. Cloudflare משמש לאימות בעלות ב־TXT זמני; אין ליצור רשומת A/AAAA או CNAME ציבורית לשער. ה־CA אינו מתחבר לשירות Windows. שם התעודה עשוי להופיע ב־Certificate Transparency ציבורי.

## 3. התקנת win-acme והנפקה ראשונית

לחצו לחיצה ימנית על `scripts\Prepare-CloudCertificate.bat` > Run as administrator, הקלידו `PREPARE`. הקיצור מוריד את שתי החבילות הרשמיות מגרסת v2.4.1 (build 2444, פורסמה 10.11.2026), מאמת SHA-256 שנבדק מול רשימת נכסי השחרור, מחלץ לתיקייה ייעודית תחת Program Files, קובע ACL ומגדיר במפורש Let's Encrypt (ברירת המחדל החדשה של win-acme היא ZeroSSL). החשבון והמשימה מבודדים בשם `HomeHub-ACME`, ונתוני החידוש נמצאים בתיקיית `state` המוגנת. אין צורך ב־mkcert או בהתקנת CA.

קישורים מדויקים אם ההורדה האוטומטית נחסמת:

* https://github.com/win-acme/win-acme/releases/download/v2.4.1/win-acme.v2.4.1.2444.x64.pluggable.zip — SHA256 `2faa095ea5264191a219b6935d56e59e2ef6153ab651d919e009ecfe72371630`
* https://github.com/win-acme/win-acme/releases/download/v2.4.1/plugin.validation.dns.cloudflare.v2.4.1.2444.zip — SHA256 `a077c43537711a795d444494c5396f9bbbbac70a252fdfe2d978483a1cdc9c10`

שמרו את שני קובצי ZIP, בלי לשנות את שמם ובלי לחלץ. מחלון CMD מוגבה בתיקיית HomeHub הפעילו לדוגמה:

```cmd
scripts\Prepare-CloudCertificate.bat -PackageDirectory "%USERPROFILE%\Downloads"
```

הסקריפט יעתיק ויאמת את הארכיונים לפני החילוץ. אל תורידו את גרסת trimmed: היא אינה טוענת את התוסף. אין צורך להתקין ידנית .NET אם ההפצה העצמאית פועלת. אם תוכנת האבטחה חוסמת את ההרצה, אין לבטל אותה; יש לבדוק את סיבת החסימה ואת ההורדה.

### הבחירות באשף win-acme (חד פעמיות)

התפריטים באנגלית, מספרי האפשרויות משתנים בהתאם לתוספים ולמחשב; בחרו לפי השמות, לא לפי מספר משוער:

1. `M` – Create certificate (full options), לא ברירת המחדל של IIS. אם כבר נוצר renewal בשם זה, בחרו Manage renewals ובדקו אותו במקום להנפיק כפילות.
2. `Manual input` – Host: `home-lan.bargig-furniture.com` בלבד. ללא `https://`, ללא `:38739` וללא wildcard.
3. Friendly name: לחצו Enter להשארת `[Manual] home-lan.bargig-furniture.com`.
4. `Would you like to split this source into multiple certificates?` – `4: Single certificate`.
5. `How would you like prove ownership for the domain(s)?` – `6` היה המספר של Cloudflare DNS במחשב הראשון; ודאו את השם `Create verification records in Cloudflare DNS`. לא HTTP-01 או TLS-ALPN.
6. `API Token for Cloudflare` – `1: Type/paste in console`, הזינו את טוקן ה־DNS בממשק האשף. לא הטוקן של Wrangler, לא מפתח HomeHub. הקליטה מוסתרת.
7. `Save to vault for future reuse?` – `y`. בשאלה `Please provide a unique name to reference this secret` הזינו `HomeHub-Cloudflare-DNS` (שם מקומי, לא הטוקן). אם השם כבר קיים, בדקו את ההגדרה הקיימת.
8. `What kind of private key should be used for the certificate?` – RSA (במחשב הראשון `2`; ודאו את השם).
9. `How would you like to store the certificate?` – `4: Create PEM encoded files (for Apache, nginx, etc.)`.
10. `File path` – Enter רק אם ברירת המחדל היא `C:\Program Files\HomeHub-ACME\certificates\home-lan.bargig-furniture.com` (או Program Files בפועל); אחרת הזינו את הנתיב שהסקריפט הציג.
11. `Password to set for the private key .pem file` – `1: None`. הקובץ מוגן ב־ACL; HomeHub אינו קורא PEM מוצפן בסיסמה.
12. `Would you like to store it in another way too?` – `6: No (additional) store steps`.
13. `Which installation step should run first?` – `3: No (additional) installation steps`. אין IIS ואין סקריפט חידוש.
14. `Certificate profile to use` – `2: classic` (כמו במחשב הראשון). לא shortlived או tlsserver בשלב זה. תוקף הפרופילים עשוי להשתנות.
15. `Terms of service / Open in default application?` – `y` לפתיחת התנאים לקריאה; אשרו את התנאים רק אם מסכימים להם. הזינו כתובת דוא״ל פעילה אם מתבקשת.
16. ודאו שהאימות DNS וההנפקה הצליחו. אם מוצעת יצירת scheduled task, אשרו. בשאלה `Do you want to specify the user the task will run as?` בחרו `n` – SYSTEM (ברירת המחדל בגרסה זו).
17. חזרתם לתפריט הראשי? הקלידו `Q`. הקיצור יוודא שנוצרו שני קובצי ה־PEM הדרושים ושמשימת חידוש פעילה מפנה אל win-acme הייעודי ו־Let's Encrypt בהרשאת SYSTEM. עצם קיום הקבצים והמשימה אינו הוכחה לחידוש או לתקינות; בדקו את השלבים הבאים.

**למחשבים נוספים:** במצב `this-pc` כל מחשב הוא שרת HTTPS עצמאי: התקינו את HomeHub, השתמשו בעותק נקי של המקור וב־Node.js (הקיצורים עדיין אינם חלק מהמתקין), הריצו את Prepare, Setup ו־Test לפי הסדר, וצרו חשבון HomeHub מקומי רק אם חסר. מומלץ טוקן DNS נפרד לכל שרת כך שניתן לבטל אותו בנפרד; אין להעתיק את תיקיית ACME, כספת הסודות או המפתח הפרטי מהמחשב הראשון. אין צורך ב־CA חדש במאגר האמון, בהעלאה חוזרת לקלאוד או ביצירת אתר חדש. אפשר לבחור אותו שם חשבון בכל מחשב אבל המפתחות המקומיים עשויים להיות שונים. שימו לב למגבלת Let's Encrypt של עד חמש הנפקות חדשות לאותה קבוצת שמות בשבעה ימים (https://letsencrypt.org/docs/rate-limits/); אל תנפיקו מחדש בכל עדכון. במצב שער מרכזי רק השרת זקוק לתעודה ומפתח; שאר הלקוחות זקוקים ל־DNS פנימי שמפנה אליו, להרשאה ולגישה ברשת, אך אינם זקוקים להתקנת win-acme. זה מסלול נפרד, לא Setup במצב this-pc.

אם Cloudflare אינו מופיע באשף, בדקו ש־`wacs.exe` רץ מתוך התיקייה הייעודית של v2.4.1, ושהתוסף באותה גרסה חולץ. אפשר לבדוק טעינת תוספים באמצעות `wacs.exe --baseuri https://acme-v02.api.letsencrypt.org/ --verbose`, ללא הדפסת טוקנים. אין להריץ שוב ושוב הנפקה כפויה אם מתקבלת שגיאה — קיימות מגבלות קצב של Let's Encrypt.

## 4. הפעלת HomeHub

הפעילו `scripts\Setup-CloudLocal.bat` כמנהל **באותו חשבון** והקלידו `SETUP`. הוא מאמת את שרשרת התעודה, שם ה־SAN, תוקף וזוג המפתח; שומר גיבוי ל־gateways.json הקודם, בוחר `tlsSource: "acme"`, מוסיף מיפוי hosts ל־127.0.0.1 רק לשם השער ומרענן DNS. הוא לא פותח פורטים או מתקין root CA. אם קיימת הגדרת LAN מרכזית, שימו לב שזו החלפה למצב מחשב עצמאי. להגדרת LAN מרכזית ידנית עם מקור ACME השתמשו ב־`scripts\Configure-CloudLan.bat --acme <local IPv4> <private CIDR>` והגדירו DNS פנימי וחומת אש בנפרד. אין לכתוב את כתובת האתר הציבורי ל־hosts.

קבצים ישנים `lan-cert.pem` ו־`lan-key.pem` נשארים ללא שינוי. התאימות הקודמת זמינה במפורש באמצעות `scripts\Setup-CloudLocal.bat -UseExistingPem` או `scripts\Configure-CloudLan.bat --this-pc`; אין fallback אוטומטי מתעודת ACME כושלת לתעודה פרטית. אין להסיר CA ישן באופן אוטומטי: אם הותקן בעבר mkcert, יש לבדוק שימושים אחרים לפני הסרתו.

## 5. בדיקת קבלה

ודאו ש־HomeHub המעודכן פועל. הריצו `Manage.cmd lan-status` במשתמש הרגיל. צפוי `listening: true`, `certificateSource: "acme"`, `certificateExpiresAt` בתאריך עתידי, `error: null` וכתובת `127.0.0.1`. אם עדיין מופיע מקור local, בדקו שהגרסה החדשה של Platform מותקנת וש־gateways.json אכן מעודכן. לאחר שינוי התצורה, אפשר לתת לשער לבצע את בדיקת התעודה המחזורית או להפעיל מחדש את השירות בדרך הרגילה.

הריצו `scripts\Test-CloudGateways.bat` במשתמש הרגיל, לא כמנהל. הוא קורא בלבד ובודק לכל שער באתר: DNS, HTTPS באמצעות curl ללא עקיפת אימות, תשובת `/homehub-probe` לשער המקומי, ותעודה תקינה לשער המרוחק (במחשב הבית צפוי 403, כי הוא עצמו אינו מכשיר מורשה); וגם שהאתר הציבורי עונה ושמדיניות האבטחה שלו מתירה את שני השערים. אם נכשל, אין לעקוף TLS. בדקו במידת הצורך `https://home-lan.bargig-furniture.com:38739/` ב־Edge. פתחו `https://home.bargig-furniture.com/` ולחצו התחברות לבית; אשרו Local network/Loopback network access אם נדרש. צרו חשבון רק אם אין: `Manage.cmd lan-account list` ואז `Manage.cmd lan-account set household control all` (מחליף מפתח אם שם כבר קיים). אין לשתף את מפתח הגישה. בדקו מצלמות, הקלטות, מעבר בין מכשירים וחזרה לבית. מסגרת האתר אמורה לשמור את הדומיין הציבורי בשורת הכתובת.

## תעודה לשער המרוחק (Tailscale)

במחשב הבית בלבד, אחרי שהוגדר `gateways.remote` בהגדרת האתר: לחיצה ימנית על חלון CMD > Run as administrator, ובתיקיית המקור:

```cmd
scripts\Prepare-CloudCertificate.bat -Gateway remote
```

הסקריפט מציג את השם `home-remote.bargig-furniture.com` ואת תיקיית ה־PEM שלו (`C:\Program Files\HomeHub-ACME\certificates\home-remote.bargig-furniture.com`), ומשתמש באותו win-acme ובאותה משימת חידוש. באשף בחרו כמו בפרק 3, עם שני הבדלים: ב־Manual input הזינו את השם המרוחק, ובשאלת File path **הזינו את התיקייה שהסקריפט הציג** (ברירת המחדל של האשף היא תיקיית השם המקומי). אם האשף מציע להשתמש בסוד שכבר נשמר בכספת, אפשר לבחור בו; אחרת הזינו את טוקן ה־DNS שוב. אימות DNS-01 אינו דורש שהשם יפנה למחשב, ולכן אפשר להנפיק לפני יצירת רשומת ה־A. בסיום הסקריפט מפנה ל־`scripts\Setup-Tailnet.bat` ([tailnet.md](tailnet.md)); אין להריץ `scripts\Setup-CloudLocal.bat` לשם המרוחק.

## 6. תחזוקה וחידוש

win-acme מחזיק renewal ומבצע חידוש בעת הצורך באמצעות משימת Windows. בדקו ב־Task Scheduler או באמצעות PowerShell מוגבה: `Get-ScheduledTask | Where-Object TaskName -like '*HomeHub-ACME*' | Get-ScheduledTaskInfo`. השם המדויק תלוי בגרסה; אם אין משימה, פתחו שוב את win-acme והשתמשו באפשרות יצירת משימת חידוש, בלי להנפיק תעודה כפולה. ניתן לפתוח את האשף שוב באמצעות `scripts\Prepare-CloudCertificate.bat` (הכלי הקיים לא מותקן מחדש). קובצי לוג תחת `C:\Program Files\HomeHub-ACME\state\` בתיקיית endpoint וה־Log שלה. בדקו את היסטוריית המשימה והודעות שגיאה, ובפרט שהמחשב אינו כבוי תמיד בזמן החידוש ושלטוקן DNS אין תאריך תפוגה בלתי מנוהל. אין לבצע force renew תכוף; בדיקה בטוחה היא הרצת משימת החידוש הרגילה ובדיקת תוצאה. חידוש שלא הגיע זמנו עשוי לדלג על ההנפקה, וזה תקין.

HomeHub קורא ישירות את `<hostname>-chain.pem` ואת `<hostname>-key.pem` מהתיקייה המוגנת (ללא העתקת מפתחות לתיקיית האתר או להרצת סקריפט בהרשאת SYSTEM). בבדיקות המחזוריות התעודה החדשה תיטען רק אחרי אימות הזוג והשרשרת. אם כתיבה חלקית או שגיאת חידוש גורמות לקבצים לא תקינים, השער שומר את הקשר הקודם הפעיל כל עוד הוא בתוקף ומנסה שוב; אם השירות מתחיל מחדש בזמן שקובצי החידוש אינם תקינים, הוא לא ייפתח עד שהקבצים יתוקנו. אם התעודה הפעילה פגה, השער מפסיק לקבל חיבורים עד לקבלת תעודה תקפה. בדקו `certificateExpiresSoon` ואת `lanCertificateReloadFailed`. אין צורך לבנות מחדש או להעלות את האתר בכל חידוש. גיבויי HomeHub אינם כוללים את מפתחות ACME או טוקן DNS; אובדן המכונה מצריך הנפקה חדשה. הסרת HomeHub אינה מסירה אוטומטית את win-acme, הרשאותיו או משימת החידוש הייעודית; בעת הפסקת השימוש בטלו renewal דרך הכלי, בדקו שלא נותרו renewals רצויים, הסירו את המשימה הייעודית ובטלו את הטוקן אם אינו משמש אחרים.

## מקורות ומגבלות

* https://github.com/win-acme/win-acme/releases/tag/v2.4.1
* https://www.win-acme.com/reference/plugins/validation/dns/cloudflare
* https://www.win-acme.com/reference/plugins/store/pemfiles
* https://www.win-acme.com/manual/automatic-renewal
* https://letsencrypt.org/docs/challenge-types/

קוד השער נבדק בסביבת Node עם שרשרת תעודות בדיקה, תעודה לא מהימנה וזוג מפתחות בלתי תואם. ההתקנה, ACL, האשף, משימת Windows, החידוש האמיתי מול Let's Encrypt ו־Cloudflare, וגישה בדפדפן ובציוד הפיזי דורשים בדיקת קבלה במחשב Windows. אין דיווח על הנפקה אמיתית לפני ביצועה בפועל.
