// How AirCare and its Home shortcut name one reading of fine particles.
export const airQualityLabels = {
  good: 'איכות אוויר טובה',
  moderate: 'איכות אוויר בינונית',
  poor: 'איכות אוויר ירודה',
};
export type AirQuality = keyof typeof airQualityLabels;

// Xiaomi Smart Air Purifier 4 separates yellow and orange within the
// middle range. Use one amber phase for both on HomeHub's three-step display.
export const airQuality = (pm25: number): AirQuality => (pm25 <= 20 ? 'good' : pm25 <= 55 ? 'moderate' : 'poor');
