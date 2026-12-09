import { BriefcaseBusiness, Building2, Inbox, ShieldCheck, Wallet } from 'lucide-react';
import { getPresentationGroup,getContextEntry, type ShellNavigationItem,type NavigationGroupId } from '../../navigation';
export function MobileNavigationBar({ items, role, activeSection, onNavigate, onPrimarySelect }: {
  items: ShellNavigationItem[]; role: string; activeSection: string; onNavigate: (section: string, page: string) => void; onMore?: () => void;
  onPrimarySelect?:(group:NavigationGroupId)=>void;
}) {
  const group = activeSection === 'messages' ? undefined : getPresentationGroup(role, activeSection);
  return <nav className="eflow-mobile-navigation-bar" aria-label="Mobile primary navigation" data-tour-id="primary-navigation">
    {([['my-work', 'My Work', BriefcaseBusiness], ['workspaces', 'Workspace', Building2], ['inbox', 'Inbox', Inbox], ['accounting', 'Accounting', Wallet], ['admin-center', 'Admin', ShieldCheck]] as const).map(([id, label, Icon]) => {
      const item=getContextEntry(items,id,activeSection);
      const hasAlert=items.some(candidate=>candidate.group===id&&candidate.hasAlert);
      return item ? <button key={id} type="button" data-tour-section={item.id} aria-current={group === id ? 'page' : undefined} onClick={() => onPrimarySelect?onPrimarySelect(id):onNavigate(item.id, item.pages[0].label)}><span className="eflow-mobile-navigation-bar__icon"><Icon size={19} aria-hidden="true" />{hasAlert && <span className="eflow-navigation-alert" aria-label="Actions pending" />}</span><span className="eflow-mobile-navigation-bar__label">{label}</span></button> : null;
    })}
  </nav>;
}
