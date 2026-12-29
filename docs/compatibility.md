# HomeHub — תאימות לגרסאות קודמות

כל רכיב מתעדכן בנפרד, והאתר נפרס בנפרד מהמחשבים. לכן יש זמן שבו גרסה חדשה עובדת מול ישנה. הדף מונה כל מקום בקוד שקיים רק בגלל זה: מי צריך אותו, ממתי הוא מיותר ומה בודק אותו. **עודכן:** 29.12.2026.

מוחקים שורה כשתנאי ההסרה מתקיים בכל המחשבים, גם בגרסה הקודמת ששמורה לחזרה (`Manage.cmd status` מציג את שתיהן), ורק אחרי חיפוש צרכנים במאגר ובחבילה הבנויה. מסלול חדש כזה נרשם כאן באותו שינוי.

## בין רכיבים מותקנים

| מה נשמר | מי צריך | מיותר כאשר | בדיקה |
| --- | --- | --- | --- |
| `operationClock: 1` בתשובת המצב. בלעדיו דף הניהול אינו שולח שוב בקשה שאבדה, ומציג שתוצאתה אינה ידועה | Hub מול Platform מלפני 30.11.2026 | אין Platform כזה לחזור אליו | `tests/management-page.test.mjs`, ‏`tests/hub-contracts.test.mjs` |
| מזהי בקשות תחזוקה שמתחילים ב־`ff` | Platform ישן דוחה אותם במקום להריץ בקשה פעמיים | לעולם לא מסירים: זה מבנה המזהה | `tests/maintenance.test.mjs` |
| קובצי `stop` ו־`engine.pid` ודגל `--homehub-preflight` של Switcher, במקום `HOMEHUB_STOP_FILE` ו־`HOMEHUB_PREFLIGHT` | גרסאות Switcher מותקנות מכריזות על `gracefulStop: 1` ומבינות רק את אלה | בשני צעדים: גרסת Switcher שמשתמשת ב־`serve_managed` ומכריזה על כך בזהות הגרסה, ואחרי שהיא גם הגרסה הקודמת בכל מחשב, הסרת התנאי מ־`platform/processes.mts` | `apps/switcher/tests`, ‏`tests/lifecycle.test.mjs` |
| `voiceHold` בזהות הגרסה של Dreame | חזרה למנוע מלפני 16.12.2026, שאינו יודע שחבילת קול עדיין מותקנת | אין מנוע כזה לחזור אליו | `tests/safety-state.test.mjs` |
| `compatible` של go2rtc ב־`config/apps.json` | גרסאות Camera ששמורות לחזרה עם מנוע קודם | הגרסה הוסרה מכל מחשב | `tests/maintenance.test.mjs` |
| `source.direct ?? source.recordings` ב־`apps/camera/device-request.mts` | כלי מצלמות מלפני 2.12.2026 | הכלי נבנה תמיד יחד עם השירות, לכן בעדכון הבא של חוזה המקורות | `apps/camera/tests/camera-catalog.test.mjs` |

## האתר מול המחשבים

| מה נשמר | מי צריך | מיותר כאשר | בדיקה |
| --- | --- | --- | --- |
| הודעת `homehub:gateway-ready` בלי `path` | שער מלפני 18.12.2026 | אין שער כזה לחזור אליו | `tests/cloud-site.test.mjs` |
| קריאת `homehub.connectedOnce`. האתר אינו כותב אותו עוד | דפדפן שהתחבר לאחרונה לפני שהזיכרון לכל נתיב נוסף ב־20.12.2026 | חצי שנה אחרי פריסת האתר של 29.12.2026 | `tests/cloud-site.test.mjs` |

## הענן מול המחשבים

| מה נשמר | מי צריך | מיותר כאשר | בדיקה |
| --- | --- | --- | --- |
| סקירה קבועה כשהשרת עונה 404 ל־`syncHeads` | פרויקט Supabase בלי המיגרציה `20261222000100` | מוחלט שאין תמיכה בפרויקט כזה | `tests/cluster/shadow-agent.test.mjs` |
| בירור `native-hold-v3`, ‏`v2`, ‏`v1` ו־`map-hold-v1` בריצת L20 | שרת או מחשב מתאם בגרסה קודמת של הפרוטוקול | כל המחשבים והשרת מדווחים על `native-hold-v3` | `tests/cluster/dreame-history-run.test.mjs` |
| התיקייה `shortcut-aliases` | שמות קיצורים ששמר מחשב לפני 18.12.2026. היא נותנת ערך ראשון בלבד | הקובץ החדש קיים בכל מחשב | `tests/cluster/dreame-alias.test.mjs` |

## נתונים ששמורים אצל המשתמש

אלה אינם תלויים בגרסה מותקנת אלא בנתונים או בדפדפן שלא נפתח זמן רב. הסרה מאבדת רק העדפה ישנה.

| מה נשמר | בדיקה |
| --- | --- |
| תזמוני תאורה שבהם הגדרה שאינה משתנה שמורה כ־`null` | `apps/lighting/tests/test_application.py` |
| איכות השידור לכל מצלמה תחת `camera-hub.quality.*` | `apps/camera/tests/live-quality-preference.test.mjs` |
| `policy` ו־`engine` של פריסת המצלמות בלי מספר גרסה | `apps/camera/tests/live-policy.test.mjs` |
| קיצורי חדרים של Dreame ששמורים בדפדפן לכל גרסת מפה | `apps/dreame/tests/room-cleaning.spec.ts` |
| סיבוב מפה תחת `dreame.rotation.*` | `apps/dreame/tests/map-view.spec.ts` |
| קיצור מצלמה בלי זהות מצלמה, שנפתח בתצוגת תאימות | `tests/display-stability.test.mjs` |

## לא תאימות

- שתי צורות שעות השקט ופקודות האתחול הישנות של המצלמות שייכות לדגמים שבשימוש. הן נשארות מאחורי המתאם של המכשיר.
- `hub/rpc.mts`, ‏`hub/managed-http.mts`, ‏`apps/camera/atomic-json.mts` ודומיהם מייצאים קובץ של חלק אחר. כל רכיב נארז לבדו, וכך יש לו נקודת חיבור אחת. בתוך אותו חלק מייבאים כל פונקציה מהקובץ שלה. `tests/import-boundaries.test.mjs` שומר אילו חלקים רשאים לייבא מאילו.
