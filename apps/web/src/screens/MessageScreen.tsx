import { useState } from "react";
import { request, type Members } from "../api.js";
import { text } from "../text.js";
import { ActionNotices, Card, Loading, useAction, useLoad } from "../ui.js";

type Member = Members["members"][number];
type Target = "group" | "member";

/** What a member is called here: their Telegram name and @username if they have one, then their team. */
const label = (member: Member) =>
  `${member.username ? `${member.claimedBy} (@${member.username})` : member.claimedBy} · ${member.team}`;

/** Lets the owner and coordinator write to the group, or to one member privately, as the bot. */
export function MessageScreen({ leagueId }: { leagueId: number }) {
  const { data, error, reload } = useLoad<Members>(`/leagues/${leagueId}/members`);
  const action = useAction(reload);
  const [target, setTarget] = useState<Target>("group");
  const [mention, setMention] = useState<number[]>([]);
  const [memberId, setMemberId] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  if (!data) return <Loading error={error} />;

  // Only someone who claimed a team can be mentioned or messaged: that's how the bot knows their Telegram account.
  const claimed = data.members.filter((member) => member.userId !== null && member.status !== "left");
  const recipient = claimed.find((member) => member.id === memberId);
  const canSend = message.trim() !== "" && (target === "group" || recipient !== undefined);

  const toggle = (id: number) =>
    setMention((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));

  const send = () =>
    void action
      .run(
        () =>
          request(
            "POST",
            `/leagues/${leagueId}/messages`,
            target === "group" ? { to: "group", text: message, mention } : { to: "member", memberId, text: message },
          ),
        {
          confirm:
            target === "group"
              ? text("web.message.confirmGroup")
              : text("web.message.confirmMember", { name: recipient?.claimedBy ?? "" }),
          done: text("web.message.sent"),
        },
      )
      .then((ok) => {
        if (!ok) return;
        setMessage("");
        setMention([]);
      });

  return (
    <>
      <ActionNotices error={action.error} done={action.done} />
      <Card title={text("web.message.title")}>
        <p className="muted small">{text("web.message.note")}</p>

        <label className="item">
          {text("web.message.to")}
          <select value={target} onChange={(event) => setTarget(event.target.value as Target)}>
            <option value="group">{text("web.message.toGroup")}</option>
            <option value="member">{text("web.message.toMember")}</option>
          </select>
        </label>

        {target === "group" ? (
          <fieldset className="item mention-list">
            <legend>{text("web.message.mention")}</legend>
            {claimed.map((member) => (
              <label className="check-row" key={member.id}>
                <input type="checkbox" checked={mention.includes(member.id)} onChange={() => toggle(member.id)} />
                <span>{label(member)}</span>
              </label>
            ))}
          </fieldset>
        ) : (
          <label className="item">
            {text("web.message.who")}
            <select
              value={memberId ?? ""}
              onChange={(event) => setMemberId(event.target.value ? Number(event.target.value) : null)}
            >
              <option value="">{text("web.message.pick")}</option>
              {claimed.map((member) => (
                <option key={member.id} value={member.id}>
                  {label(member)}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="item">
          {text("web.message.text")}
          <textarea rows={5} maxLength={2000} value={message} onChange={(event) => setMessage(event.target.value)} />
        </label>
        <div className="buttons">
          <button disabled={action.busy || !canSend} onClick={send}>
            {text("web.message.send")}
          </button>
        </div>
        {claimed.length < data.members.filter((member) => member.status !== "left").length && (
          <p className="muted small">{text("web.message.unclaimedNote")}</p>
        )}
      </Card>
    </>
  );
}
