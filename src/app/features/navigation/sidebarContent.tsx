import { getCoreSidebarContent } from "../../components/Layout/coreWorkflowNavigation";
import { isAdminRole } from "../../shared/roles";
import { getRoleNavigation } from "./roleNavigation";
import { settingsContent, sidebarContentByRole } from "./sidebarRoles";
import type { SidebarContent } from "./sidebarTypes";
import { isAdministrativeNavigationSection } from "./navigationPermissions";

export type { MenuItem, MenuSection, SidebarContent } from "./sidebarTypes";

export function getSidebarContent(
  role: string,
  section: string,
): SidebarContent {
  const isAdmin = isAdminRole(role);
  if (section === 'personal_work') return {title:'My Work',sections:[{title:'Work',items:['Assigned work','Leading','Subtasks','History'].map((label,i)=>({label,isActive:i===0}))}]};
  if (section === 'dashboard') return {title:'Workspace Overview',sections:[{title:'Workspace',items:[{label:'Workspace Overview',isActive:true}]}]};
  if (section === "inbox")
    return {
      title: "Inbox",
      sections: [
        {
          title: "Personal",
          items: ['Notifications', 'Messages'].map((label, i) => ({ label, isActive: i === 0 })),
        },
      ],
    };
  if (section === "settings") return settingsContent;
  if (!isAdmin && section === "budget")
    return {
      title: "Office Budget",
      sections: [
        {
          title: "Office",
          items: [{ label: "Office Budget", isActive: true }],
        },
      ],
    };
  if (!isAdmin && section === "team")
    return {
      title: "Analytics",
      sections: [
        {
          title: "People",
          items: [
            { label: "Analytics", isActive: true },
            { label: "Office Team" },
          ],
        },
      ],
    };
  if (!isAdmin && section === 'intelligence') return {title:'Analytics',sections:[{title:'Insights',items:[{label:'Analytics',isActive:true}]}]};

  if (isAdmin && section === "users")
    return {
      title: "User Management",
      sections: [
        {
          title: "Administration",
          items: [
            { label: "All Users", isActive: true },
            { label: 'Locked out accounts' },
            { label: "Role Defaults" },
            { label: "User Access" },
            { label: "Account Audit" },
            { label: "System Settings" },
          ],
        },
      ],
    };
  if (!isAdmin && section === "accounting_releases")
    return {
      title: "Voucher & Cash Releases",
      sections: [
        {
          title: "Accounting",
          items: [
            { label: "Voucher & Cash Releases" },
            { label: "Settlements" },
          ],
        },
      ],
    };
  const coreContent = getCoreSidebarContent(role, section);
  if (coreContent) return coreContent;

  const roleMap = sidebarContentByRole[role];
  if (roleMap?.[section]) return roleMap[section];

  if (!isAdmin && isAdministrativeNavigationSection(section)) {
    const administrativeContent = sidebarContentByRole.admin?.[section];
    if (administrativeContent) return administrativeContent;
  }

  const config = getRoleNavigation(role);
  const navItem = config.navItems.find((item) => item.id === section);
  if (navItem) {
    return {
      title: navItem.label,
      sections: [
        {
          title: "Workspace",
          items: [{ label: navItem.label, isActive: true }],
        },
      ],
    };
  }

  return { title: "Dashboard", sections: [] };
}
