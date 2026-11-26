try {
  const response = await fetch('/api/cameras', { signal: AbortSignal.timeout(4500) });
  if (response.ok) {
    const { cameras } = await response.json();
    if (cameras.length) {
      const count = cameras.length === 1 ? 'ערוץ אחד' : cameras.length + ' ערוצי וידאו';
      document.querySelector('#camera-count').textContent = 'צפייה ישירה · ' + count;
    }
  }
} catch {
  // The camera page handles engine availability.
}
