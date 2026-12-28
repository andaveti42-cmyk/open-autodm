export function inboxCommand(text: string): 'stop' | 'human' | 'message' {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[՞՜՛]/gu,'').replace(/[\p{P}\p{Cf}]/gu,' ').trim().replace(/\s+/g,' ');
  if (['stop','unsubscribe','դադար','դադարեցնել','այլևս մի գրեք','այլեւս մի գրեք','стоп','отписаться'].includes(normalized)) return 'stop';
  if (['operator','human','օպերատոր','оператор'].includes(normalized)) return 'human';
  return 'message';
}

