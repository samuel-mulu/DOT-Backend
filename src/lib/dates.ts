// The bakery's day follows Addis Ababa time, wherever the server runs.
export const todayIso = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Addis_Ababa' }).format(new Date());
export const dateOnly = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
