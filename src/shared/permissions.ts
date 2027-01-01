export const ROLES = ['ADMIN', 'MANAGER', 'PRODUCTION', 'CASHIER'] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  ADMIN: 'Admin',
  MANAGER: 'Manager',
  PRODUCTION: 'Production',
  CASHIER: 'Cashier',
};

export const PERMISSIONS = [
  { key: 'products.view', group: 'Products', label: 'See products' },
  { key: 'products.manage', group: 'Products', label: 'Add and edit products and categories' },
  { key: 'prices.view', group: 'Products', label: 'See prices' },
  { key: 'prices.manage', group: 'Products', label: 'Change prices' },
  { key: 'standards.manage', group: 'Products', label: 'Set standard quantities' },
  { key: 'locations.manage', group: 'Setup', label: 'Manage branches and production' },
  { key: 'paymentMethods.manage', group: 'Setup', label: 'Manage payment methods' },
  { key: 'wasteReasons.manage', group: 'Setup', label: 'Manage waste reasons' },
  { key: 'users.manage', group: 'System', label: 'Manage users' },
  { key: 'audit.view', group: 'System', label: 'See the activity log' },
  { key: 'transfers.create', group: 'Daily work', label: 'Send stock' },
  { key: 'transfers.receive', group: 'Daily work', label: 'Confirm received stock' },
  { key: 'closes.submit', group: 'Daily work', label: 'Close the day' },
  { key: 'closes.verify', group: 'Daily work', label: 'Verify or reopen a day, and undo a wrong confirmation' },
  { key: 'sales.create', group: 'Daily work', label: 'Sell with a receipt, bulk or single, and see the prices there' },
  { key: 'sales.price', group: 'Daily work', label: 'Change the price on a sale' },
  { key: 'money.give', group: 'Money and attendance', label: 'Hand over cash' },
  { key: 'money.receive', group: 'Money and attendance', label: 'Receive cash, and see what every location still holds' },
  { key: 'attendance.view', group: 'Money and attendance', label: 'See the attendance of everyone' },
  { key: 'reports.view', group: 'Reports', label: 'See and download reports' },
] as const;

export type Permission = (typeof PERMISSIONS)[number]['key'];
export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key) as [Permission, ...Permission[]];

// Starting values. The admin can change them on the Permissions page. ADMIN always has everything.
export const DEFAULT_PERMISSIONS: Record<Exclude<Role, 'ADMIN'>, Permission[]> = {
  MANAGER: ['products.view', 'prices.view', 'standards.manage', 'wasteReasons.manage', 'audit.view', 'closes.verify', 'reports.view', 'sales.price', 'money.receive', 'attendance.view'],
  PRODUCTION: ['products.view', 'transfers.create', 'transfers.receive', 'sales.create', 'sales.price', 'money.give', 'money.receive', 'attendance.view'],
  CASHIER: ['products.view', 'prices.view', 'transfers.create', 'transfers.receive', 'closes.submit', 'sales.create', 'money.give'],
};

// These roles work in one place only, and the API limits them to it.
export const LOCATION_ROLES: readonly Role[] = ['PRODUCTION', 'CASHIER'];
