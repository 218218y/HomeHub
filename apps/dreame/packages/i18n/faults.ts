import type { Language } from './index';

type FaultCopy = readonly [summary: string, help?: string];
type FaultEntry = readonly [codes: readonly number[], he: FaultCopy, en: FaultCopy];

// Device codes follow the Dreame Control ErrorCode table. Group codes only where
// the same user-facing explanation and checks apply.
const entries: readonly FaultEntry[] = [
  [
    [1, 6],
    ['הגלגלים אינם נוגעים ברצפה · העבירו את השואב למשטח ישר'],
    ['Wheels off the floor · Place the robot on a level surface'],
  ],
  [
    [2],
    ['חיישני המדרגות זיהו נפילה או התלכלכו', 'הרחיקו את השואב מקצה המדרגה ונגבו בעדינות את חיישני התחתית במטלית יבשה.'],
    [
      'Cliff sensors detected a drop or are dirty',
      'Move the robot away from the edge and gently wipe the underside sensors with a dry cloth.',
    ],
  ],
  [
    [3, 5],
    ['פגוש ההתנגשות תקוע', 'בדקו שאין לכלוך ברווח סביב הפגוש. לחצו עליו בעדינות מכמה נקודות ובדקו שהוא חוזר למקום.'],
    [
      'Bumper is stuck',
      'Remove any debris around the bumper. Gently press it in several places and check that it springs back.',
    ],
  ],
  [[4], ['השואב מוטה · הניחו אותו במצב ישר על הרצפה'], ['Robot is tilted · Set it upright on the floor']],
  [
    [7, 26],
    ['חיישן התנועה האופטי חסום · נגבו את חלון החיישן במטלית יבשה'],
    ['Optical motion sensor is obstructed · Wipe its window with a dry cloth'],
  ],
  [
    [8],
    ['מיכל האבק חסר · הכניסו את המיכל והמסנן עד שיישבו במקומם'],
    ['Dust bin missing · Refit the bin and filter securely'],
  ],
  [
    [9],
    ['השואב לא מזהה את מיכל המים המשולב · הוציאו והחזירו אותו למקומו'],
    ['Combined water tank not detected · Remove and reseat it'],
  ],
  [
    [10],
    ['מיכל המים של השואב ריק · מלאו אותו בהתאם להוראות הדגם'],
    ['Robot water tank empty · Refill it as directed for your model'],
  ],
  [
    [11, 51],
    ['מיכל האבק או המסנן זקוקים לניקוי', 'רוקנו את המיכל, הוציאו לכלוך מהמסנן ובדקו שהוא יבש לפני ההחזרה.'],
    [
      'Dust bin or filter needs cleaning',
      'Empty the bin, clear debris from the filter and let it dry before refitting.',
    ],
  ],
  [
    [12],
    ['המברשת הראשית תקועה', 'כבו את השואב, הוציאו את המברשת הראשית והסירו שיער או חוטים, כולל מהקצוות.'],
    [
      'Main brush is stuck',
      'Turn off the robot, remove the main brush and clear hair or thread, including around the ends.',
    ],
  ],
  [
    [13],
    ['מברשת הצד תקועה · כבו את השואב והסירו שיער או חוטים מהמברשת'],
    ['Side brush is stuck · Turn off the robot and clear hair or thread'],
  ],
  [
    [14, 30],
    [
      'זרימת האוויר או מנוע השאיבה דורשים בדיקה',
      'רוקנו את המיכל ובדקו שהמסנן יבש ופתחי האוויר פתוחים. אם התקלה חוזרת, פנו לשירות.',
    ],
    [
      'Airflow or suction motor needs attention',
      'Empty the bin and check that the filter is dry and the air passages are clear. Contact support if it recurs.',
    ],
  ],
  [
    [15, 31],
    ['הגלגל השמאלי תקוע · כבו את השואב והסירו לכלוך סביב הגלגל'],
    ['Left wheel is stuck · Turn off the robot and clear debris around the wheel'],
  ],
  [
    [16, 32],
    ['הגלגל הימני תקוע · כבו את השואב והסירו לכלוך סביב הגלגל'],
    ['Right wheel is stuck · Turn off the robot and clear debris around the wheel'],
  ],
  [
    [17, 18, 25, 91, 92, 93, 94, 96, 226],
    [
      'מכשול חוסם את תנועת השואב',
      'הזיזו חפצים, כבלים או רהיטים שחוסמים את המעבר. הניחו את השואב על רצפה פנויה והמשיכו.',
    ],
    [
      'Robot is blocked by an obstacle',
      'Clear objects, cords or furniture from its path. Put the robot on clear flooring and resume.',
    ],
  ],
  [
    [19, 1000],
    [
      'השואב לא הצליח למצוא את התחנה או לחזור אליה',
      'בדקו שהתחנה מחוברת לחשמל, שהגישה אליה פנויה ושהיא נמצאת במיקום השמור במפה.',
    ],
    [
      'Robot could not find or return to the dock',
      'Check that the dock has power, its path is clear and it is in its mapped location.',
    ],
  ],
  [[20, 75], ['הסוללה חלשה · החזירו את השואב לעמדת הטעינה'], ['Battery low · Return the robot to its dock']],
  [
    [21, 22, 29],
    [
      'תקלה בטעינה או בסוללה',
      'בדקו שהתחנה מקבלת חשמל ונגבו את מגעי הטעינה במטלית יבשה. פנו לשירות אם השואב עדיין לא נטען.',
    ],
    [
      'Charging or battery fault',
      'Check that the dock has power and wipe the charging contacts with a dry cloth. Contact support if charging still fails.',
    ],
  ],
  [
    [23, 43, 44, 45, 46, 89, 123, 207, 229, 230],
    [
      'בדיקה פנימית של השואב נכשלה',
      'כבו והפעילו את השואב לפי הוראות הדגם. אם הקוד חוזר, מסרו לשירות את הקוד ואת דגם השואב.',
    ],
    [
      'Robot self-check failed',
      'Restart the robot as directed for your model. If the code returns, give support the code and model.',
    ],
  ],
  [
    [24, 40],
    ['מצלמת הניווט חסומה או לא זמינה', 'הסירו כיסוי או לכלוך ונגבו את חלון המצלמה במטלית רכה ויבשה.'],
    [
      'Navigation camera obstructed or unavailable',
      'Remove any cover or debris and wipe the camera window with a soft, dry cloth.',
    ],
  ],
  [
    [27, 39],
    ['חיישן אינפרא־אדום חסום · נגבו את חלון החיישן במטלית יבשה'],
    ['Infrared sensor obstructed · Wipe the sensor window with a dry cloth'],
  ],
  [
    [28, 117],
    ['תחנת העגינה אינה מקבלת חשמל · בדקו את הכבל ואת השקע'],
    ['Dock has no power · Check the power cord and outlet'],
  ],
  [
    [33, 34, 35],
    ['חיישן התנועה הפנימי דורש בדיקה', 'הניחו את השואב על רצפה ישרה והפעילו אותו מחדש. אם ההודעה חוזרת, פנו לשירות.'],
    [
      'Internal motion sensor needs attention',
      'Place the robot on a level floor and restart it. Contact support if the message returns.',
    ],
  ],
  [
    [36, 37, 41],
    ['חיישן מגנטי דיווח על הפרעה · הרחיקו מגנטים מאזור השואב'],
    ['Magnetic sensor detected interference · Move magnets away from the robot'],
  ],
  [
    [38, 42, 50],
    [
      'זרימת המים או משאבת המים דורשות בדיקה',
      'בדקו שיש מים נקיים ושהמיכלים מותקנים היטב. אם התקלה חוזרת לאחר בדיקת המיכלים, פנו לשירות.',
    ],
    [
      'Water flow or pump needs attention',
      'Check that there is clean water and the tanks are seated. Contact support if the fault recurs after checking the tanks.',
    ],
  ],
  [
    [47, 63, 64],
    ['הדרך לתחנת העגינה חסומה · פנו את השטח מול התחנה'],
    ['Route to the dock is blocked · Clear the area in front of it'],
  ],
  [
    [48, 49, 79, 217],
    [
      'מודול הלייזר של הניווט חסום או תקוע',
      'הסירו חפצים מסביב למודול הלייזר ובדקו שהוא נקי. הימנעו מסיבוב או הרמה בכוח.',
    ],
    [
      'Navigation laser module is blocked or stuck',
      'Clear the area around the laser module and check that it is clean. Avoid forcing it to turn or lift.',
    ],
  ],
  [
    [54, 57],
    ['חיישן הקצה חסום · נגבו בעדינות את החיישן בצד השואב'],
    ['Edge sensor is obstructed · Gently wipe the sensor on the side of the robot'],
  ],
  [
    [55, 99],
    ['השואב מתקשה לנוע על השטיח · שטחו את השוליים או סמנו אזור אסור במפה'],
    ['Robot is having trouble on carpet · Flatten the edges or mark a no-go zone'],
  ],
  [
    [56, 58],
    [
      'חיישן זיהוי מכשולים או שטיח דורש בדיקה',
      'נגבו את חלונות החיישנים בצדדים ובתחתית במטלית יבשה ופנו את השטח סביב השואב.',
    ],
    [
      'Obstacle or carpet sensor needs attention',
      'Wipe the side and underside sensor windows with a dry cloth and clear the area around the robot.',
    ],
  ],
  [
    [59, 65, 66, 67, 78],
    [
      'השואב נמצא באזור חסום או מוגבל במפה',
      'העבירו את השואב לרצפה פנויה ובדקו את הקומה הפעילה, האזורים האסורים והקירות הווירטואליים.',
    ],
    [
      'Robot is in a blocked or restricted area on the map',
      'Move it onto clear flooring and check the active floor, no-go zones and virtual walls.',
    ],
  ],
  [
    [61, 62],
    ['אין מסלול פתוח ליעד · פתחו דלתות ופנו את המעבר'],
    ['No clear route to the target · Open doors and clear the path'],
  ],
  [
    [68, 114],
    ['השטיפה הסתיימה · הסירו ונקו את המגבים כשהשואב עוצר'],
    ['Mopping finished · Remove and clean the pads once the robot stops'],
  ],
  [
    [69, 70],
    ['מגב השתחרר במהלך הניקיון', 'בדקו ששני המגבים מחוברים היטב לתושבות ושהתושבות מותקנות במקומן.'],
    [
      'A mop pad detached during cleaning',
      'Check that both pads are secured to their holders and that the holders are fitted.',
    ],
  ],
  [
    [71, 72, 201],
    ['אחד המגבים לא מסתובב', 'כבו את השואב, בדקו אם שיער או חוטים נכרכו סביב תושבת המגב, והחזירו אותה היטב.'],
    [
      'A mop pad will not turn',
      'Turn off the robot, remove any hair or thread around the holder and refit it securely.',
    ],
  ],
  [
    [74, 85, 111, 126, 127, 202, 215],
    [
      'השואב לא זיהה התקנה תקינה של המגבים',
      'בדקו שהמגבים והתושבות נקיים ומותקנים במקומם. בדגם שמחבר מגבים אוטומטית, בדקו שגם מקומות העגינה שלהם נקיים.',
    ],
    [
      'Robot could not detect correctly fitted mops',
      'Check that the pads and holders are clean and seated. If your dock attaches the mops automatically, clear the holder slots too.',
    ],
  ],
  [[76], ['מיכל המים המלוכלכים חסר · הכניסו אותו עד שיישב היטב'], ['Used-water tank missing · Reseat it securely']],
  [
    [80, 81, 90],
    [
      'השואב לא הצליח לזהות את מיקומו',
      'הניחו אותו ליד התחנה או באזור מוכר ופנוי ובדקו שהמפה תואמת לקומה שבה הוא נמצא.',
    ],
    [
      'Robot could not determine its location',
      'Place it near the dock or in a familiar clear area and check that the map matches the current floor.',
    ],
  ],
  [
    [82, 98],
    ['השואב מחליק · יבשו את הרצפה או העבירו אותו למשטח יציב'],
    ['Robot is slipping · Dry the floor or move it onto stable flooring'],
  ],
  [
    [84, 122],
    [
      'השואב דיווח על התראה כללית',
      'בדקו את פירוט המצב באפליקציית היצרן. אם ההתראה חוזרת או שהשואב נעצר, מסרו לשירות את הקוד והדגם.',
    ],
    [
      'Robot reported a general alert',
      'Check the manufacturer app for status details. If the alert recurs or the robot stops, give support the code and model.',
    ],
  ],
  [
    [86, 106, 108, 118],
    ['מיכל המים המלוכלכים מלא או לא מוכנס היטב', 'רוקנו את המיכל, בדקו שהאטם נקי וסגרו את המכסה לפני ההחזרה לתחנה.'],
    [
      'Used-water tank is full or not seated',
      'Empty the tank, check that its seal is clean and latch the lid before refitting.',
    ],
  ],
  [
    [88, 203],
    ['מנגנון ההרמה תקוע · הסירו לכלוך גלוי כשהשואב כבוי'],
    ['Lift mechanism is stuck · Clear visible debris with the robot off'],
  ],
  [
    [95],
    ['השואב זיהה שיפוע עם סכנת נפילה · העבירו אותו למשטח ישר'],
    ['Robot detected an unsafe slope · Move it to a level surface'],
  ],
  [
    [97],
    ['זוהה אדם או בעל חיים במסלול · פנו מקום לשואב לעבור'],
    ['Person or pet in the path · Clear space for the robot to pass'],
  ],
  [
    [101, 104, 121],
    [
      'שקית האבק מלאה או שתעלת הריקון סתומה',
      'בדקו את שקית האבק והחליפו אם היא מלאה. נקו לכלוך גלוי מפתחי מעבר האבק בשואב ובתחנה.',
    ],
    [
      'Dust bag full or emptying duct blocked',
      'Check the dust bag and replace it if full. Clear visible debris from the dust openings on the robot and dock.',
    ],
  ],
  [
    [102, 103],
    ['מכסה תא האבק פתוח או שהשקית חסרה · התקינו שקית וסגרו את המכסה'],
    ['Dust compartment open or bag missing · Fit the bag and close the cover'],
  ],
  [
    [105, 107, 116],
    [
      'מיכל המים הנקיים ריק או לא מותקן היטב',
      'מלאו מים נקיים, בדקו שהמצוף נע בחופשיות והחזירו את המיכל עד שיישב היטב.',
    ],
    [
      'Clean-water tank is empty or not seated',
      'Fill with clean water, check that the float moves freely and reseat the tank.',
    ],
  ],
  [
    [109, 110, 112, 119, 124, 125, 129, 227],
    [
      'התחנה לא מצליחה לנקז מים או לשטוף את המגבים',
      'רוקנו והחזירו את מיכל המים המלוכלכים. נקו את מגש השטיפה ופתח הניקוז והוציאו לכלוך גלוי מהמסנן אם הוא נשלף.',
    ],
    [
      'Dock cannot drain water or wash the mops',
      'Empty and reseat the used-water tank. Clear the wash tray and drain and clean the removable filter if fitted.',
    ],
  ],
  [
    [120],
    ['התחנה לא מזהה מגבים · בדקו שהמגבים מונחים במקומם בתחנה'],
    ['Mops not detected in the dock · Check that they are in their dock slots'],
  ],
  [
    [128],
    [
      'תחנת העגינה דיווחה על תקלה',
      'בדקו שהיא מחוברת לחשמל ושהמיכלים ומגש השטיפה יושבים היטב. אם הקוד חוזר, פנו לשירות.',
    ],
    [
      'Dock reported a fault',
      'Check that it has power and the tanks and wash tray are seated. Contact support if the code recurs.',
    ],
  ],
  [
    [200],
    ['השואב מחליק ליד וילון · הרימו את שולי הווילון מהמסלול'],
    ['Robot is slipping near a curtain · Lift the curtain clear of its path'],
  ],
  [
    [209, 223, 224],
    ['מכסה גליל השטיפה חסום או לא סגור · נקו סביבו ובדקו שהוא נעול'],
    ['Mop roller cover blocked or open · Clear debris and check that it is latched'],
  ],
  [
    [210, 218, 222, 225],
    ['גליל השטיפה תקוע · כבו את השואב ובדקו שאין שיער או חפץ סביב הגליל'],
    ['Mop roller stuck · Turn off the robot and clear hair or objects around the roller'],
  ],
  [
    [212],
    ['הזרוע של השואב נעצרה · פנו מכשולים מסביבה והימנעו מהזזה בכוח'],
    ['Robot arm stopped · Clear obstructions and avoid forcing it'],
  ],
  [
    [213],
    ['מיכל המים הנקיים בשואב ריק · מלאו אותו לפי הוראות הדגם'],
    ['Robot clean-water tank empty · Refill it as directed for your model'],
  ],
  [
    [214],
    ['מיכל המים המלוכלכים בשואב מלא · רוקנו אותו לפי הוראות הדגם'],
    ['Robot used-water tank full · Empty it as directed for your model'],
  ],
  [
    [228],
    ['הגלגלים הראשיים דורשים בדיקה · כבו את השואב והסירו לכלוך משני הגלגלים'],
    ['Main wheels need attention · Turn off the robot and clear debris around both wheels'],
  ],
];

const faults = new Map(entries.flatMap(([codes, he, en]) => codes.map(code => [code, { he, en }] as const)));
const fallback: Record<Language, FaultCopy> = {
  he: [
    'הקוד לא מזוהה עבור השואב',
    'בדקו אם האפליקציה של היצרן מציגה פירוט. אם ההתראה נמשכת או שהשואב נעצר, מסרו לשירות את הקוד, הדגם וגרסת הקושחה.',
  ],
  en: [
    'Unrecognized fault code for this robot',
    'Check the manufacturer app for more detail. If the alert persists or the robot stops, give support the code, model and firmware version.',
  ],
};

export function faultCopy(code: number, language: Language): FaultCopy {
  return faults.get(code)?.[language] ?? fallback[language];
}
