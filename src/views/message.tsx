import type { Person } from "../types";
import { smsUri, whatsappUri } from "../domain/messages";

/**
 * Nothing on the web can tell whether someone has WhatsApp, so people say so on their profile (or an
 * organizer does for them). Texting stays available, since a number can lose WhatsApp.
 */
export function MessageButtons(props: {
  person: Pick<Person, "phone" | "texts_opt_out" | "has_whatsapp">;
  body: string;
  /** What's being sent, such as "link", to tell the buttons apart. */
  what?: string;
}) {
  const { person, body, what } = props;
  if (!person.phone || person.texts_opt_out) return null;
  const suffix = what ? ` ${what}` : "";
  const text = <a class={person.has_whatsapp ? "button secondary" : "button"} href={smsUri([person.phone], body)}>Text{suffix}</a>;
  if (!person.has_whatsapp) return text;
  return (
    <>
      <a class="button" href={whatsappUri(body, person.phone)}>WhatsApp{suffix}</a>
      {text}
    </>
  );
}
