// HSE - BEnd icons: Lucide (https://lucide.dev, ISC licence), one consistent outline style.
// Pages import the names below, so the set can change here without touching them.
import type { LucideIcon, LucideProps } from 'lucide-react';
import {
  Activity,
  Archive,
  ArrowUpDown,
  Bell,
  Braces,
  Calendar,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleAlert,
  CircleCheck,
  CircleUserRound,
  Copy,
  CornerDownLeft,
  Database,
  Download,
  Ellipsis,
  File,
  Heart,
  Folder,
  FolderCog,
  GitMerge,
  Globe,
  GripVertical,
  HardDrive,
  Info,
  KeyRound,
  Layers,
  LayoutDashboard,
  Link,
  Lock,
  LockOpen,
  LogOut,
  MessagesSquare,
  PanelBottom,
  Menu,
  PanelLeft,
  Pencil,
  PictureInPicture2,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  Settings,
  ShieldCheck,
  Sparkles,
  SquareTerminal,
  Table2,
  Trash2,
  TriangleAlert,
  Upload,
  Users,
  Webhook,
  X,
} from 'lucide-react';

type P = Omit<LucideProps, 'ref'> & { size?: number; title?: string };

function icon(Base: LucideIcon) {
  return function Icon({ size = 18, title, className, ...rest }: P) {
    return (
      <Base
        size={size}
        strokeWidth={1.75}
        className={`ico${className ? ` ${className}` : ''}`}
        aria-hidden={title ? undefined : true}
        role={title ? 'img' : undefined}
        {...rest}
      >
        {title && <title>{title}</title>}
      </Base>
    );
  };
}

// ---------------------------------------------------------------- navigation
export const IconOverview = icon(LayoutDashboard);
export const IconTables = icon(Table2);
export const IconUsers = icon(Users);
export const IconStorage = icon(HardDrive);
export const IconRules = icon(ShieldCheck);
export const IconFunctions = icon(Braces);
export const IconJobs = icon(CalendarClock);
export const IconRealtime = icon(Radio);
export const IconMessaging = icon(MessagesSquare);
export const IconSettings = icon(Settings);
export const IconSearch = icon(Search);
export const IconAccount = icon(CircleUserRound);
export const IconSignOut = icon(LogOut);
export const IconSql = icon(SquareTerminal);
export const IconDatabase = icon(Database);
export const IconPromote = icon(GitMerge);
export const IconProjects = icon(Layers);
export const IconProjectSettings = icon(FolderCog);

// ---------------------------------------------------------------- actions and states
export const IconPlus = icon(Plus);
export const IconClose = icon(X);
export const IconRefresh = icon(RefreshCw);
export const IconChevronLeft = icon(ChevronLeft);
export const IconChevronRight = icon(ChevronRight);
export const IconChevronDown = icon(ChevronDown);
export const IconSort = icon(ArrowUpDown);
export const IconLock = icon(Lock);
export const IconUnlock = icon(LockOpen);
export const IconKey = icon(KeyRound);
export const IconCopy = icon(Copy);
export const IconTrash = icon(Trash2);
export const IconEdit = icon(Pencil);
export const IconDrag = icon(GripVertical);
export const IconLink = icon(Link);
export const IconInfo = icon(Info);
export const IconHeart = icon(Heart);
export const IconWarning = icon(TriangleAlert);
export const IconCheck = icon(Check);
export const IconCheckCircle = icon(CircleCheck);
export const IconCircle = icon(Circle);
export const IconAlertCircle = icon(CircleAlert);
export const IconMore = icon(Ellipsis);
export const IconLive = icon(Activity);
export const IconEnter = icon(CornerDownLeft);
export const IconDownload = icon(Download);
export const IconUpload = icon(Upload);
export const IconReset = icon(RotateCcw);
export const IconPlay = icon(Play);
export const IconDock = icon(PanelBottom);
export const IconFloat = icon(PictureInPicture2);
export const IconCalendar = icon(Calendar);
export const IconHook = icon(Webhook);
export const IconGlobe = icon(Globe);
export const IconBell = icon(Bell);
export const IconSpark = icon(Sparkles);
export const IconSidebar = icon(PanelLeft);
export const IconMenu = icon(Menu);
export const IconFolder = icon(Folder);
export const IconFile = icon(File);
export const IconArchive = icon(Archive);
export const IconServers = icon(Server);
