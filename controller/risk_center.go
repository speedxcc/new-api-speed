package controller

import (
	"bytes"
	"io"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
)

// Deliberately exclude the environment proxy, redirects and all inbound credentials.
var riskClient = &http.Client{
	Transport:     &http.Transport{MaxIdleConnsPerHost: 2},
	Timeout:       22 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

type riskDecision struct {
	Action  string `json:"action"`
	UserID  int    `json:"uid"`
	Trace   string `json:"trace"`
	Minutes int    `json:"minutes"`
	Note    string `json:"note"`
}

// RiskWarning only returns a flag for the logged-in account. No client-supplied identity.
func RiskWarning(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	id, ok := middleware.GetSessionAuthIdentity(c)
	if !ok {
		c.AbortWithStatus(http.StatusForbidden)
		return
	}
	secret := os.Getenv("SF_RISK_SECRET")
	if len(secret) < 32 {
		c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"warning": false}})
		return
	}
	riskRequest(c, secret, id.UserID, "/warning", nil, 1024)
}

// RiskCenter is registered only on explicitly listed RootAuth routes.
func RiskCenter(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	id, ok := middleware.GetSessionAuthIdentity(c)
	if !ok || c.GetInt("role") != common.RoleRootUser {
		c.AbortWithStatus(http.StatusForbidden)
		return
	}
	secret := os.Getenv("SF_RISK_SECRET")
	if len(secret) < 32 {
		c.AbortWithStatus(http.StatusServiceUnavailable)
		return
	}
	method := c.Request.Method
	var path string
	var body []byte
	requestLimit, responseLimit := int64(32768), int64(2<<20)
	if c.FullPath() == "/api/risk-center/keywords" {
		requestLimit, responseLimit = 9<<20, 9<<20
	}
	if method != http.MethodGet {
		if c.ContentType() != "application/json" || c.GetHeader("X-Risk-Request") != "1" {
			c.AbortWithStatus(http.StatusBadRequest)
			return
		}
		raw, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, requestLimit))
		if err != nil {
			c.AbortWithStatus(http.StatusRequestEntityTooLarge)
			return
		}
		body = raw
	}
	switch c.FullPath() {
	case "/api/risk-center/report":
		path = "/report"
	case "/api/risk-center/keywords":
		path = "/keywords"
	case "/api/risk-center/config":
		path = "/config"
	case "/api/risk-center/preview":
		path = "/preview"
	case "/api/risk-center/action":
		path = "/action"
		var input riskDecision
		if common.Unmarshal(body, &input) != nil || input.UserID < 0 {
			c.AbortWithStatus(http.StatusBadRequest)
			return
		}
		switch input.Action {
		case "ban", "release":
			action := "disable"
			if input.Action == "release" {
				action = "enable"
			}
			if input.UserID <= 0 {
				c.AbortWithStatus(http.StatusBadRequest)
				return
			}
			if requireAdminUserProof(c, service.VerificationScopeAdminUserManage, service.AdminUserManageContext{UserID: input.UserID, Action: action}) == nil {
				return
			}
		case "dismiss":
		default:
			c.AbortWithStatus(http.StatusBadRequest)
			return
		}
		// Forward only the canonical fields bound to the operation proof.
		encoded, err := common.Marshal(input)
		if err != nil {
			c.AbortWithStatus(http.StatusBadRequest)
			return
		}
		body = encoded
	default:
		c.AbortWithStatus(http.StatusNotFound)
		return
	}
	riskRequest(c, secret, id.UserID, path, body, responseLimit)
}

func riskRequest(c *gin.Context, secret string, actor int, path string, body []byte, responseLimit int64) {
	req, err := http.NewRequestWithContext(c.Request.Context(), c.Request.Method, "http://risk:8091"+path, bytes.NewReader(body))
	if err != nil {
		c.AbortWithStatus(http.StatusBadGateway)
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Risk-Secret", secret)
	req.Header.Set("X-Risk-Actor", strconv.Itoa(actor))
	res, err := riskClient.Do(req)
	if err != nil {
		c.AbortWithStatus(http.StatusBadGateway)
		return
	}
	defer res.Body.Close()
	payload, err := io.ReadAll(io.LimitReader(res.Body, responseLimit))
	if err != nil || res.StatusCode != http.StatusOK || int64(len(payload)) >= responseLimit {
		c.AbortWithStatus(http.StatusBadGateway)
		return
	}
	c.Data(http.StatusOK, "application/json; charset=utf-8", payload)
}
