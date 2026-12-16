# מחקר מצלמת Dreame · P2

ב־16.12.2026 התקבלו שני פריימים בניסוי מקצה לקצה ב־Windows, עם פענוח אמיתי ב־FFmpeg ממקור וידאו סינתטי ובדיקת סגירת הסשן מול מתאם הבדיקה. ההוכחה החסרה היא פריים מהשואב מחוץ ל־Dreamehome. לשם כך דרוש לקוח שמקבל הרשאת מדיה למכשיר, משלים את שער ה־PIN לפי הצורך ויודע להחזיר אישור סגירה מהשואב.

## ראיות משתי היחידות

| מכשיר ובדיקה | תוצאה | מקור הראיה |
| --- | --- | --- |
| L20 Ultra `r2253w`, קושחה `4.3.6_1639`, חשבון `sg` | בצפייה שהבעלים פתח ב־Dreamehome הופיעו `vendorAlibaba`, שמונה אירועי `alibabaSdkTracker` ושני אירועי `alibabaVideoCallback`. נקלטו כ־5 MB בתהליך הצפייה המסומן במשך 43 שניות לפי מוני האפליקציה. שדה סוג החיבור לא הופיע בתגים שנקראו. הבעלים אישר שסגר את הנגן אחרי תום חלון המדידה. | צפייה שדיווח הבעלים, לוגים ומוני UID מצונזרים ב־ADB. אין אישור סיום מצד השואב. |
| L20 Ultra, קריאה נפרדת דרך HomeHub | השואב והמטמון ענו. מאפיין הספק והסטטוס החזירו קוד ‎−1 בהקשר האבחון. זה תואם לבדיקה הקודמת, שבה פרופיל החשבון כן החזיר שיוך לערוץ. | קריאת חומרה מצונזרת ו[תוצאות P1](README.md#p1--ניסיון-להגיע-למדיה-עצמאית). |
| X40 Ultra `r2416c`, קושחה `4.3.9_1771`, בעגינה | `provider=alibaba`, ‏`providerSource=robot`, ‏`providerReadCode=0` ו־`providerInitialized=true`. מאפיין מצב המצלמה החזיר ‎−1. הקריאה בוצעה אחרי פתיחת תצוגה מקומית נפרדת ב־HomeHub ואימות היעד. היא לא פתחה מצלמה. | אבחון חומרה דרך מנוע HomeHub המותקן `0.2.11`. |

## השוואה לקוד הקיים

נבדק ראש המאגר הציבורי `4aed6ebf5c02e7377f5bd686f9543908ae43e91c` והושווה ל־npm ‏`@apocaliss92/nodedreame@1.12.5`, קומיט `e84cd79`. השינוי ביניהם הוא תהליך הפרסום ל־npm. [השוואת הקומיטים](https://github.com/apocaliss92/nodedreame/compare/e84cd79...4aed6eb)

| שכבה | מימוש ב־nodedreame והשלכה על HomeHub |
| --- | --- |
| חשבון Dreame | הלקוח משתמש בכניסת OAuth ורענון, מגדיר `sg`, וקורא לאותם ממשקי פרופיל וקוד הרשאה שכבר נבדקו ב־HomeHub. אין צורך להחליף את ניהול חשבון Dreame של HomeHub כדי לצרוך את הפלט של מקור מדיה. [הגדרת האזור](https://github.com/apocaliss92/nodedreame/blob/4aed6eb/src/auth/config.ts) · [קריאות החשבון](https://github.com/apocaliss92/nodedreame/blob/4aed6eb/src/video/client.ts) |
| הרשאת LinkVisual | `DreameVideoSession` ממיר את קוד החשבון ל־OpenAccount, מקבל `iotToken` ומבקש מקור מדיה. ברירת המחדל משתמשת בזהות אפליקציה ובסוד חתימה קבועים. טבלת האזורים משייכת `sg` ל־`ap-southeast-1`. השיוך נמצא בקוד וטרם אומת עבור המדיה של היחידות. ב־HomeHub אומת רק השלב של קבלת הקוד מ־Dreame. [מימוש הסשן](https://github.com/apocaliss92/nodedreame/blob/4aed6eb/src/video/aliyun/session.ts) · [מודל הרשאת האפליקציה](https://help.aliyun.com/en/document_detail/2546058.html) |
| שליטת Monitor | `DreameCameraController` מקבל אובייקטים נפרדים לשליטת MIoT ולקבלת מקור. הוא מאתחל את הסוכן, מנסה לפתוח Monitor ומוודא PIN לפי הצורך, מתחזק את הסשן וסוגר אותו. במודול L20 שנבדק יש גם בחירת ספק דינמית ותזמון ייעודי של התחברות הנגן ביחס לתשובת השואב. לא נמצאה בקוד `nodedreame` בדיקה שמאשרת את `r2253w` או `r2416c` במפורש. המתודה `close` ממתינה לקריאת הפעולה ואינה מפרשת את קוד תשובת השואב. [מימוש הבקר](https://github.com/apocaliss92/nodedreame/blob/4aed6eb/src/video/monitor/controller.ts) · [מיפוי מודול L20](README.md#p0--זיהוי-הספק-וחוזה-הפתיחה) |
| מדיה | `LvRtmpClient` מטפל ב־RTMP Private Mode, מפענח את מבנה FLV ומפיק יחידות H.264 ומסגרות שמע. `DreameCameraStream` קושר את חיי הבקר והחיבור ומעביר את הפריימים לצרכן. הבקר הנוכחי מבקש ממסר עם `encrypted: false`. לכן שימוש ישיר בנתיב הקיים ישנה את מאפייני ההצפנה של המדיה. תוסף Scrypted משתמש באותה ספרייה ומתעד שמעקב מדויק אחר ניתוק הצרכן עוד היה בתכנון. [לקוח RTMP](https://github.com/apocaliss92/nodedreame/blob/4aed6eb/src/video/media/lv-rtmp-client.ts) · [חיי זרם הווידאו](https://github.com/apocaliss92/nodedreame/blob/4aed6eb/src/video/media/camera-stream.ts) · [Scrypted](https://www.npmjs.com/package/@apocaliss92/scrypted-dreame-native) |

## המסלולים שנבדקו

- `QueryLiveStreaming` הוא ממשק שרת של Alibaba. התיעוד כולל RTMP, ‏HLS ו־HTTP-FLV, בחירת הצפנה ותוקף לכתובת. הדוגמה משתמשת בהרשאת AccessKey או STS של פרויקט IoT. ה־`iotId` שזוהה וקוד האצלת החשבון של Dreame אינם מספקים את ההרשאה הזו. בתחנה לא נמצא פרופיל Alibaba מוגדר או משתני הרשאה מתאימים, ולכן לא נשלחה בקשת OpenAPI עבור השואב. קיים גם `StopLiveStreaming` להפסקת שידור המכשיר. נדרש אימות נפרד של סגירת Monitor של Dreame כדי לקבוע שהסשן הנבחר הסתיים. [CLI LinkVisual](https://help.aliyun.com/zh/cli/linkvisual-cli-reference) · [דוגמת IoT Studio](https://help.aliyun.com/en/iot-studio/use-cases/use-iot-studio-to-play-live-video-streams-from-a-link-visual-camera)
- לקוח PC של Alibaba קיים בתיעוד. ה־SDK קשור לאפליקציה המוגדרת בפרויקט LinkVisual ולמוצרים שהוקצו לה. ‏WebRTC הוא מסלול מדיה אפשרי לאחר אימות ואיתות. לא נמצא לקוח WebRTC עצמאי שפורסם למכשירים האלה. Tasshack מדווח על ראיה בחומרה שלו ל־Tencent, ועל מיפוי Alibaba בקוד האפליקציה. [SDK למחשב](https://help.aliyun.com/zh/linkvisual/get-the-app-s-sdk) · [הגדרת פרויקט](https://help.aliyun.com/zh/linkvisual/create-an-app-and-configure-it) · [Tasshack #1933](https://github.com/Tasshack/dreame-vacuum/issues/1933)
- הדיווח של dani811 על וידאו ב־go2rtc מתייחס ל־L40 Ultra AE ‏`r2579a` באזור `eu`. בגרסה הציבורית `v1.10.0` לא נמצא מקור `dreame://`. נכון לסבב זה, ב־nodedreame #2 היו אפס תגובות והפניות האחרונות של הבעלים ב־go2rtc וב־Tasshack עדיין לא קיבלו תגובה. [nodedreame #2](https://github.com/apocaliss92/nodedreame/issues/2) · [go2rtc #2632](https://github.com/AlexxIT/go2rtc/issues/2632) · [go2rtc v1.10.0](https://github.com/AlexxIT/go2rtc/releases/tag/v1.10.0) · [Tasshack #1933](https://github.com/Tasshack/dreame-vacuum/issues/1933)

## הרצת ניסוי מדיה מחוץ לאמולטור

`probe-media.mjs` מתחבר למתאם מקומי ומצפה לקבל FLV או MPEG-TS אחרי שהמתאם פתח את סשן הצפייה בדרך המורשית שלו. הפריימים מפוענחים בזיכרון. הפלט כולל ספירת פריימים, זמן לפריים ראשון ותוצאת הסגירה. קוד יציאה 0 דורש שני פריימים ואישור סגירה מהמתאם. שני פריימים מאשרים פענוח, והמקור שמקים המתאם קובע אם זו מדידה של וידאו חי מהשואב.

```powershell
node apps/dreame/research/camera/probe-media.mjs 'C:\tools\ffmpeg.exe' http://127.0.0.1:8099 20
$env:DREAME_CAMERA_TEST_FFMPEG = 'C:\tools\ffmpeg.exe'
node --test apps/dreame/research/camera/*.test.mjs
```

המתאם העתידי מאזין ב־loopback ומופנה במפורש ליחידת הבדיקה. הוא מחזיק את פרטי הגישה ומנהל את ה־PIN, את חיווי הפרטיות ואת הצפנת המקור. `id` נבחר מראש בידי כלי הניסוי כדי שהכלי יוכל לסגור את הסשן גם אם תשובת הפתיחה אבדה.

| בקשה | חוזה המתאם |
| --- | --- |
| `POST /sessions/{id}` | יוצר סשן מורשה יחיד עם מגבלת הזמן `expiresInSeconds` שמגיעה בגוף הבקשה. מחזיר `201` אחרי פתיחה. |
| `GET /sessions/{id}/video` | מחזיר `200` וזרם חי מסוג `video/mp2t` או `video/x-flv` של אותו סשן. |
| `DELETE /sessions/{id}` | מפסיק את התחזוקה ומסיים את הסשן בצד השואב. מחזיר `204` אחרי אישור ברמת המכשיר לאותו סשן. `202` מתאים לסיום שנשלח ועדיין לא אושר. סגירה חוזרת בטוחה. המתאם מונע מפתיחה מאוחרת לחדש סשן שעבורו כבר התקבלה סגירה. תפוגה נדרשת גם במקרה שתהליך הניסוי נותק. |

מימוש המתאם של Dreame עדיין חסר. מתאם הבדיקה מספק מדיה סינתטית ומדמה את תשובת הסגירה, וכך אפשר לבדוק כבר עכשיו את גבולות הזמן, את פענוח הפריימים ואת ההבחנה בין אישור שהתקבל לבין בקשה שנשלחה בלבד.
