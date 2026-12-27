package system_setting

import (
	"net/url"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
)

// ValidateFrontendAddress accepts an optional HTTPS origin configured by the root administrator.
func ValidateFrontendAddress(value string) error {
	if value == "" {
		return nil
	}
	const invalidAddress = "Enter an HTTPS site address without credentials, paths, query parameters, or fragments"
	u, err := url.Parse(value)
	if err != nil || u.Scheme != "https" || u.User != nil ||
		common.Validate.Var(u.Hostname(), "hostname_rfc1123|ip") != nil ||
		(strings.HasPrefix(u.Host, "[") && !strings.Contains(u.Hostname(), ":")) ||
		strings.ContainsAny(value, "?#%") || strings.HasSuffix(u.Host, ":") ||
		(u.Path != "" && u.Path != "/") {
		return common.NewMessage(invalidAddress)
	}
	if port := u.Port(); port != "" {
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			return common.NewMessage(invalidAddress)
		}
	}
	return nil
}

// PasswordResetBaseURL never infers a recovery destination from request headers.
func PasswordResetBaseURL() string {
	common.OptionMapRWMutex.RLock()
	frontend, server := common.OptionMap["FrontendAddress"], ServerAddress
	common.OptionMapRWMutex.RUnlock()

	if frontend != "" && ValidateFrontendAddress(frontend) == nil {
		return strings.TrimSuffix(frontend, "/")
	}
	return strings.TrimRight(server, "/")
}
