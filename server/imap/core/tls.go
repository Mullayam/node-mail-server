package factory

import (
	"crypto/tls"

	"github.com/ProtonMail/gluon"
)

func TLSOptions(cfg *tls.Config) []gluon.Option {
	return []gluon.Option{gluon.WithTLS(cfg), gluon.WithLoginRequiresTLS()}
}
