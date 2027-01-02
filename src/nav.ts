import { IndianRupee, ChartSpline, Radar, BarChart3, BookOpenCheck, Boxes, CookingPot, Images, KanbanSquare, Lightbulb, Megaphone, MapPinned, MessageCircle, MessagesSquare, Package, TriangleAlert, Truck, Users, Workflow, type LucideIcon } from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** Starts a new group (sidebar heading and home-screen section). */
  group?: string;
  /** One line on the phone home screen. */
  hint: string;
}

export const NAV: NavItem[] = [
  { to: '/orders', label: 'Orders', icon: Package, group: 'Sales', hint: 'Ship, track and deliver' },
  { to: '/leads', label: 'Leads', icon: Users, hint: 'Customers and contacts' },
  { to: '/prospects', label: 'Prospects', icon: Radar, hint: 'Find shops and gyms, email them, book meetings' },
  { to: '/pipeline', label: 'Pipeline', icon: KanbanSquare, hint: 'Deals by stage' },
  { to: '/whatsapp', label: 'WhatsApp', icon: MessageCircle, hint: 'Customer replies and automatic messages' },
  { to: '/social', label: 'Instagram & Facebook', icon: MessagesSquare, hint: 'Direct messages and automatic replies' },
  { to: '/workflows', label: 'Workflows', icon: Workflow, hint: 'Follow-up emails' },
  { to: '/analytics', label: 'Analytics', icon: BarChart3, hint: 'Sales and trends' },
  { to: '/insights', label: 'Insights', icon: Lightbulb, hint: 'Customer value, website funnel, segments and competitors' },
  { to: '/marketing', label: 'Ads', icon: Megaphone, group: 'Marketing', hint: 'Ad spend and the sales it brings' },
  { to: '/marketing/insights', label: 'Ad insights', icon: ChartSpline, hint: 'Performance by period, who responds, income map and what to test' },
  { to: '/marketing/buyers-map', label: 'Buyers map', icon: MapPinned, hint: 'Where your orders come from, state by state' },
  { to: '/content', label: 'Content', icon: Images, hint: 'Posts for Instagram, Facebook and WhatsApp' },
  { to: '/inventory', label: 'Inventory', icon: Boxes, group: 'Production', hint: 'Stock, lots and expiry' },
  { to: '/production', label: 'Production', icon: CookingPot, hint: 'Batches and recipes' },
  { to: '/purchases', label: 'Purchases', icon: Truck, hint: 'Suppliers and bills' },
  { to: '/money', label: 'Money', icon: IndianRupee, group: 'Finance', hint: 'What you can spend, plan and profit rules' },
  { to: '/accounts', label: 'Accounts', icon: BookOpenCheck, hint: 'Books, bank, GST and reports' },
  { to: '/errors', label: 'Error log', icon: TriangleAlert, group: 'System', hint: 'What went wrong and how to fix it' },
];
