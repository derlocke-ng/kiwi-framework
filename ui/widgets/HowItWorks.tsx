// "How it works": the topics an app is built from (shared/how.js) and lines
// of its own, as a card that opens on demand.
//
//   <HowItWorks items={[...HOW.feed, 'feed.how.circles']} />
import { mountFor } from '../../shared/apps.js';
import { HOW, HOW_TOPICS, howKey } from '../../shared/how.js';
import { Icon } from '../components';
import { useKiwi, useT } from '../hooks';

export { HOW, HOW_TOPICS, howKey };

export interface HowItWorksProps {
  /** topics ('media') and the app's own i18n keys ('feed.how.circles'), in order */
  items: readonly string[];
  id?: string;
  title?: string;
}

export function HowItWorks({ items, id = 'how', title }: HowItWorksProps) {
  const t = useT();
  // whose likes and reports count is the hub's rule, with its numbers; a hub without one has nothing to tell
  const rule = useKiwi().standing?.rule;
  const numbers = rule ? { days: rule.days, posts: rule.posts, feed: mountFor('feed', rule.space.address)?.name || rule.space.name } : undefined;
  return (
    <details className="card how" id={id}>
      <summary>
        <h2>
          <Icon name="shield" />
          <span>{title || t('how.title')}</span>
        </h2>
      </summary>
      <ul>
        {items
          .filter((item) => item !== 'standing' || rule)
          .map((item) => (
            // the strings come from the hub's own catalogs, with links and emphasis in them
            <li key={item} data-how={item} dangerouslySetInnerHTML={{ __html: t(howKey(item), item === 'standing' ? numbers : undefined) }} />
          ))}
      </ul>
    </details>
  );
}
