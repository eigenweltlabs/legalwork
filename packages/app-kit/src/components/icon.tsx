import {
  AlertTriangle, Archive, ArrowLeft, ArrowRight, Bell, BookOpen, Briefcase, Building, Calendar, CalendarClock, Check,
  CheckCircle, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Circle, ClipboardList, Clock, Copy, Download,
  ExternalLink, Eye, File, FileText, Filter, Flag, Folder, Gavel, Globe, Handshake, Hash, History, Home, Inbox, Info,
  Landmark, Layers, Link, List, ListChecks, Lock, type LucideIcon, Mail, MapPin, MessageSquare, MoreHorizontal, Paperclip,
  Pencil, Phone, Plus, RefreshCw, Save, Scale, Search, Send, Settings, Shield, SlidersHorizontal, Sparkles, Star, Table,
  Tag, Timer, Trash, Undo, Upload, User, Users, Wallet, X, XCircle,
} from "lucide-react";
import { reportUsage } from "../issues";
import { cn } from "../sdk/format";
import type { IconName } from "../types";

/** The icons of the catalog (KIT_ICONS). The type makes the compiler insist on every one of them. */
export const ICONS: Record<IconName, LucideIcon> = {
  "alert-triangle": AlertTriangle, archive: Archive, "arrow-left": ArrowLeft, "arrow-right": ArrowRight, bell: Bell,
  "book-open": BookOpen, briefcase: Briefcase, building: Building, calendar: Calendar, "calendar-clock": CalendarClock,
  check: Check, "check-circle": CheckCircle, "chevron-down": ChevronDown, "chevron-left": ChevronLeft,
  "chevron-right": ChevronRight, "chevron-up": ChevronUp, circle: Circle, "clipboard-list": ClipboardList, clock: Clock,
  copy: Copy, download: Download, "external-link": ExternalLink, eye: Eye, file: File, "file-text": FileText,
  filter: Filter, flag: Flag, folder: Folder, gavel: Gavel, globe: Globe, handshake: Handshake, hash: Hash,
  history: History, home: Home, inbox: Inbox, info: Info, landmark: Landmark, layers: Layers, link: Link, list: List,
  "list-checks": ListChecks, lock: Lock, mail: Mail, "map-pin": MapPin, "message-square": MessageSquare,
  "more-horizontal": MoreHorizontal, paperclip: Paperclip, pencil: Pencil, phone: Phone, plus: Plus,
  "refresh-cw": RefreshCw, save: Save, scale: Scale, search: Search, send: Send, settings: Settings, shield: Shield,
  "sliders-horizontal": SlidersHorizontal, sparkles: Sparkles, star: Star, table: Table, tag: Tag, timer: Timer,
  trash: Trash, undo: Undo, upload: Upload, user: User, users: Users, wallet: Wallet, x: X, "x-circle": XCircle,
};

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }) {
  const Glyph = Object.hasOwn(ICONS, name) ? ICONS[name] : undefined;
  if (!Glyph) {
    reportUsage("kit_icon", `Icon: there is no icon named "${name}".`, "Use one of the names listed under IconName.");
    return <span aria-hidden="true" className={cn("inline-block shrink-0", className)} style={{ width: size, height: size }} />;
  }
  return <Glyph aria-hidden="true" size={size} className={cn("shrink-0", className)} />;
}
