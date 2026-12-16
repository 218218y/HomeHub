# בקשת גישה לניסוי LinkVisual ב־HomeHub

**לפנות תחילה ל־Dreame**, דרך [התמיכה הרשמית](https://global.dreametech.com/pages/contact-us), ולבקש להעביר לצוות **Dreamehome Live Video / IoT integration**. אם Dreame מפנה ל־Alibaba או מאשרת רישום של HomeHub בפרויקט הרלוונטי, משתמשים בפנייה השנייה דרך [פתיחת פנייה רשמית ב־Alibaba Cloud](https://www.alibabacloud.com/help/en/after-sales-support/latest/how-do-i-request-support-from-alibaba-cloud).

## מה אומת

HomeHub קיבל מחשבון הבעלים קוד הרשאה דרך `getAuthCodeV3` וזיהה שהמכשיר מקושר לערוץ LinkVisual. מנגנון ה־OAuth של LinkVisual מתואר כחיבור בין **אפליקציה רשומה**, פרויקט ומוצר משויכים, ומערכת החשבונות שהנפיקה את הקוד. רישום אפליקציה בפרויקט חדש אינו מלמד שיש לה גישה למוצר הקיים של Dreame. Alibaba מתעדת PC SDK שניתן לבקש דרך התמיכה. זמינות גרסה עדכנית ל־Windows x64 והתאמתה לפרויקט של Dreame דורשות אישור. [רישום אפליקציה ושיוך מוצר](https://help.aliyun.com/zh/linkvisual/create-your-own-app) · [חיבור חשבון OAuth](https://help.aliyun.com/zh/linkvisual/user-account-development-guide) · [המקור ל־PC SDK](https://help.aliyun.com/zh/linkvisual/get-the-app-s-sdk)

תיאור הניסוי הקהילתי מציב את קוד החשבון לפני התחברות OpenAccount וקבלת `iotToken`. כדי לבדוק את המסלול עבור HomeHub דרוש אישור שהאפליקציה הרשומה יכולה לממש קוד שנוצר עבור חשבון Dreame המסוים, או תהליך ניפוק חדש שמיועד לאפליקציה הזאת. קוד הבדיקה הקודם נשאר בזיכרון בלבד ולא נשמר. אחרי רישום הלקוח הבדיקה תשתמש בקוד חדש. [דיווח הניסוי ב־go2rtc](https://github.com/AlexxIT/go2rtc/issues/2632)

## נוסח לשליחה ל־Dreame

**Subject — Request for a single-device LinkVisual live-video test with HomeHub**

Hello, please route this to the Dreamehome Live Video or IoT integration team.

I own a Dreame L20 Ultra (`dreame.vacuum.r2253w`, firmware `4.3.6_1639`). My Dreamehome account reports cloud region `sg`. Live video works in Dreamehome with the camera PIN, including during cleaning. For a private test, I would like to open one on-demand live-video session from HomeHub, a local Windows client, receive a current frame in memory, then end the session and confirm that it has closed. The test covers my existing device and owner account only. It preserves the camera PIN and the device privacy settings.

With my authenticated account, HomeHub confirmed that Dreame returns a LinkVisual channel binding and a `getAuthCodeV3` delegation code. Could you confirm whether Dreame can approve a Windows test client for this already-provisioned device?

1. Can you register or authorize a HomeHub test application on the existing LinkVisual product, or issue an equivalent short-lived, device-scoped media grant? Which team owns that approval?
2. Can that client exchange a fresh `getAuthCodeV3` code for a scoped LinkVisual session, or should it use a different owner-authorization flow? Please specify the approved SDK or API, client registration path, and region for this account and device.
3. Which operation or callback confirms that the media session has ended on both the server and the device? Please include the session lifetime, keepalive requirements and scope revocation mechanism if available.

If the public developer route is unavailable, is there an owner-approved sandbox or single-device partner test? Please provide an onboarding link or a secure channel for any client credentials or device details you need.

Thank you.

## נוסח לשליחה ל־Alibaba Cloud LinkVisual

**Subject — LinkVisual PC SDK and OEM device authorization for a single Windows live-video test**

Hello, please route this to LinkVisual PC SDK or partner integration support.

I would like to test one live frame and verified session closure on my existing Dreame L20 Ultra in HomeHub, a Windows client. The unit is already provisioned through Dreamehome on LinkVisual. The Dreamehome owner account reports region `sg`, and Dreame issues an owner-account delegation code.

Can a Windows test client be authorized for the existing Dreame LinkVisual product and this device with the owner's consent? Please confirm who must create or approve the product association, and whether a Dreame OEM approval or invitation is required before you can provision the app identity. If that path is available, please provide the current Windows x64 SDK or supported API, its account-code exchange and supported region mapping, and the live-session stop/status or revocation operation. Please direct me to the approved onboarding process for access scoped to one device.

Thank you.

## תנאי התחלה לניסוי

מספיק לקבל מסלול הרשמה תואם לפרויקט הקיים, או נתיב מאושר לקבלת הרשאת מדיה קצרת־חיים למכשיר. עם ההרשאה נבקש קוד חדש מהחשבון הקיים, נזין את ה־PIN ב־HomeHub מקומית, נבדוק פריים טרי בזיכרון ונסיים לפי פעולת הסגירה שהספק מתעד. ראיית הסגירה תיבדק בנפרד מעצירת הנגן המקומי. פרטי כניסה, PIN, קוד הרשאה ואסימונים אינם חלק מפנייה לתמיכה.
