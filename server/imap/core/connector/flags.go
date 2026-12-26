package connector

import (
	"context"
	"strings"

	"github.com/ProtonMail/gluon/connector"
	"github.com/ProtonMail/gluon/imap"
)

func (c *MyDBConnector) AddOrUpdateMessageFlags(ctx context.Context, cache connector.IMAPStateWrite, messageIDs []imap.MessageID, flags imap.FlagSet) error {
	return c.storeFlags(ctx, messageIDs, flags, true)
}

func (c *MyDBConnector) RemoveMessageFlags(ctx context.Context, cache connector.IMAPStateWrite, messageIDs []imap.MessageID, flags imap.FlagSet) error {
	return c.storeFlags(ctx, messageIDs, flags, false)
}

func (c *MyDBConnector) storeFlags(ctx context.Context, messageIDs []imap.MessageID, flags imap.FlagSet, on bool) error {
	for _, flag := range flags.ToSlice() {
		// \Deleted is per mailbox, and stored flags apply to the message in every mailbox.
		if strings.EqualFold(flag, imap.FlagDeleted) {
			continue
		}
		if err := c.engine.SetFlag(ctx, c.email, ids(messageIDs), flag, on); err != nil {
			return err
		}
	}
	return nil
}

func withoutReAdded(ctx context.Context, messageIDs []imap.MessageID) []imap.MessageID {
	out := make([]imap.MessageID, 0, len(messageIDs))
	for _, id := range messageIDs {
		if !connector.IsReAddedMessage(ctx, id) {
			out = append(out, id)
		}
	}
	return out
}
