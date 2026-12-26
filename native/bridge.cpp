#include "ThostFtdcTraderApi.h"
#include <atomic>
#include <chrono>

static double now_seconds() {
  using namespace std::chrono;
  return duration<double>(steady_clock::now().time_since_epoch()).count();
}
#include <cstdio>
#include <cstdlib>
#include <cstring>
#ifdef _WIN32
#include <process.h>
#else
#include <unistd.h>
#endif
using Err = CThostFtdcRspInfoField;

#include <string>
char symbol[81] = "bu2701", exchange[10] = "SHFE";

void check(Err *e) {
  if (e && e->ErrorID) {
    printf("ERR %d\n", e->ErrorID);
    _exit(2);
  }
}
void sent(int rc) {
  if (rc) {
    printf("ERR %d\n", rc);
    _exit(2);
  }
}
#ifdef QUANT_WINDOWS
void order_error(long ref, Err *e) {
  if (e && e->ErrorID)
    printf("REJECT %ld %d\n", ref, e->ErrorID);
}
#endif
struct Trader : CThostFtdcTraderSpi {
  CThostFtdcTraderApi *api{};
  CThostFtdcReqUserLoginField user{};
  std::atomic<bool> online{false};
  int id = 2;
  template <class T> T account() {
    T a{};
    strcpy(a.BrokerID, "9999");
    strcpy(a.InvestorID, user.UserID);
    return a;
  }
  void OnFrontConnected() override {
    CThostFtdcReqAuthenticateField a{};
    strcpy(a.UserID, user.UserID);
    strcpy(a.BrokerID, "9999");
    strcpy(a.AppID, "simnow_client_test");
    strcpy(a.AuthCode, "0000000000000000");
    sent(api->ReqAuthenticate(&a, 1));
  }
  void OnFrontDisconnected(int) override { _exit(4); }
  void OnRspAuthenticate(CThostFtdcRspAuthenticateField *, Err *e, int,
                         bool) override {
    check(e);
    char info[] = "";
#ifdef QUANT_WINDOWS
    sent(api->ReqUserLogin(&user, 2));
#else
    sent(api->ReqUserLogin(&user, 2, 0, info));
#endif
    memset(user.Password, 0, sizeof user.Password);
  }
  void OnRspUserLogin(CThostFtdcRspUserLoginField *r, Err *e, int,
                      bool) override {
    check(e);
    if (!r || strcmp(user.UserID, r->UserID))
      _exit(2);
    online = true;
    printf("LOGIN %s %ld %d %d\n", r->TradingDay, atol(r->MaxOrderRef),
           r->FrontID, r->SessionID);
  }
  void OnRspError(Err *e, int, bool) override { check(e); }
  void OnRspOrderInsert(CThostFtdcInputOrderField *r, Err *e, int,
                        bool) override {
#ifdef QUANT_WINDOWS
    order_error(r ? atol(r->OrderRef) : 0, e);
#else
    check(e);
#endif
  }
  void OnErrRtnOrderInsert(CThostFtdcInputOrderField *r, Err *e) override {
#ifdef QUANT_WINDOWS
    order_error(r ? atol(r->OrderRef) : 0, e);
#else
    check(e);
#endif
  }
  void OnRspOrderAction(CThostFtdcInputOrderActionField *, Err *e, int,
                        bool) override {
    check(e);
  }
  void OnErrRtnOrderAction(CThostFtdcOrderActionField *, Err *e) override {
    check(e);
  }
  void order(CThostFtdcOrderField *r, char k) {
    if (r)
      printf("%c %s %d %d %ld %c %c %c %.10g %d %d %s\n", k, r->InstrumentID,
             r->FrontID, r->SessionID, atol(r->OrderRef), r->OrderStatus,
             r->Direction, r->CombOffsetFlag[0], r->LimitPrice,
             r->VolumeTotalOriginal, r->VolumeTraded,
             *r->InsertTime ? r->InsertTime : "-");
#ifdef QUANT_WINDOWS
    if (r && k == 'R')
      printf("ORDER %ld %c %d %d %.9f\n", atol(r->OrderRef), r->OrderStatus,
             r->VolumeTraded, r->VolumeTotal, now_seconds());
#endif
  }
  void fill(CThostFtdcTradeField *r, bool realtime = false) {
#ifdef QUANT_WINDOWS
    if (r && realtime)
      printf("TRADE %ld %s %.10g %d %s %s\n", atol(r->OrderRef),
             r->TradeID, r->Price, r->Volume, r->TradeDate, r->TradeTime);
#endif
    if (r)
      printf("F %s %s %c %c %.10g %d %s\n", r->InstrumentID, r->TradeID,
             r->Direction, r->OffsetFlag, r->Price, r->Volume, r->TradeTime);
  }
  void OnRtnOrder(CThostFtdcOrderField *r) override { order(r, 'R'); }
  void OnRtnTrade(CThostFtdcTradeField *r) override { fill(r, true); }
#define RESPONSE(name, type, body)                                             \
  void OnRsp##name(CThostFtdc##type##Field *r, Err *e, int n, bool last)       \
      override {                                                               \
    check(e);                                                                  \
    if (r) {                                                                   \
      body;                                                                    \
    }                                                                          \
    if (last)                                                                  \
      printf("DONE %d\n", n);                                                  \
  }
  RESPONSE(QryTradingAccount, TradingAccount,
           printf("A %.2f %.2f %.2f %.2f %.2f\n", r->Balance, r->Available,
                  r->CurrMargin, r->PositionProfit, r->CloseProfit))
  RESPONSE(QrySettlementInfoConfirm, SettlementInfoConfirm,
           printf("S %.8s\n", r->ConfirmDate))
  RESPONSE(SettlementInfoConfirm, SettlementInfoConfirm,
           printf("S %.8s\n", r->ConfirmDate))
  RESPONSE(QryOrder, Order, order(r, 'O'))
  RESPONSE(QryTrade, Trade, fill(r))
#ifdef QUANT_WINDOWS
  RESPONSE(QryDepthMarketData, DepthMarketData,
           printf("QUOTE %s %s %.10g %.10g %.10g %d %d %s\n",
                  r->InstrumentID, r->ExchangeID, r->LastPrice, r->BidPrice1,
                  r->AskPrice1, r->BidVolume1, r->AskVolume1, r->UpdateTime))
  RESPONSE(QryInvestorPosition, InvestorPosition,
           if (r->Position)
             printf("POS %s %s %c %c %d %d %d %c\n", r->InstrumentID,
                    r->ExchangeID, r->PosiDirection, r->HedgeFlag,
                    r->Position, r->TodayPosition, r->LongFrozen + r->ShortFrozen,
                    r->PositionDate))
#else
  RESPONSE(QryInvestorPosition, InvestorPosition,
           if (r->Position)
               printf("P %s %c %d %d %d %c %.12g\n", r->InstrumentID,
                      r->PosiDirection, r->Position, r->TodayPosition,
                      r->LongFrozen + r->ShortFrozen, r->HedgeFlag,
                      r->OpenCost))
#endif
  RESPONSE(
      QryInstrument, Instrument,
      if ((r->ProductClass == '1' || r->ProductClass == '2' ||
           r->ProductClass == '6') &&
          r->IsTrading && r->PriceTick > 0) {
        std::string name;
        const char *digits = "0123456789abcdef";
        for (unsigned char c : r->InstrumentName) {
          if (!c)
            break;
          name += digits[c >> 4];
          name += digits[c % 16];
        }
        printf("I %s %s %s %c %.10g %d %s %d %d\n", r->InstrumentID,
               r->ExchangeID, r->ProductID, r->ProductClass, r->PriceTick,
               r->VolumeMultiple, name.empty() ? "00" : name.c_str(),
               r->MinLimitOrderVolume, r->MaxLimitOrderVolume);
      })
  void command(char *line) {
    if (!online)
      return;
    char op, dir, offset, kind;
    int front, session;
    double price;
    long ref;
    if (sscanf(line, "%c %d", &op, &id) != 2)
      return;
    switch (op) {
    case 'I': {
      CThostFtdcQryInstrumentField a{};
      char field, value[81];
      if (sscanf(line, "I %*d %c %80s", &field, value) != 2)
        _exit(2);
      if (field == 'P')
        strcpy(a.ProductID, value);
      else
        strcpy(a.InstrumentID, value);
      sent(api->ReqQryInstrument(&a, id));
      break;
    }
    case 'M': {
      if (sscanf(line, "M %*d %80s %9s", symbol, exchange) != 2) _exit(2);
      break;
    }
    case 'S': {
      auto a = account<CThostFtdcQrySettlementInfoConfirmField>();
      sent(api->ReqQrySettlementInfoConfirm(&a, id));
      break;
    }
    case 'C': {
      auto a = account<CThostFtdcSettlementInfoConfirmField>();
      sent(api->ReqSettlementInfoConfirm(&a, id));
      break;
    }
    case 'A': {
      auto a = account<CThostFtdcQryTradingAccountField>();
      strcpy(a.CurrencyID, "CNY");
      sent(api->ReqQryTradingAccount(&a, id));
      break;
    }
#define QUERY(k, name)                                                         \
  case k: {                                                                    \
    auto a = account<CThostFtdcQry##name##Field>();                            \
                                                                               \
    sent(api->ReqQry##name(&a, id));                                           \
    break;                                                                     \
  }
      QUERY('P', InvestorPosition)
      QUERY('O', Order)
      QUERY('F', Trade)
    case 'X': {
      if (sscanf(line, "X %*d %d %d %ld", &front, &session, &ref) != 3)
        _exit(2);
      auto a = account<CThostFtdcInputOrderActionField>();
      strcpy(a.InstrumentID, symbol);
      strcpy(a.ExchangeID, exchange);
      strcpy(a.UserID, user.UserID);
      a.FrontID = front;
      a.SessionID = session;
      snprintf(a.OrderRef, sizeof a.OrderRef, "%ld", ref);
      a.ActionFlag = THOST_FTDC_AF_Delete;
      double start = now_seconds();
      int rc = api->ReqOrderAction(&a, id);
      printf("TRACE X %ld %.9f %.9f\n", ref, start, now_seconds());
      sent(rc);
      break;
    }
#ifdef QUANT_WINDOWS
    case 'Q': {
      CThostFtdcQryDepthMarketDataField a{};
      strcpy(a.InstrumentID, symbol);
      strcpy(a.ExchangeID, exchange);
      int rc = api->ReqQryDepthMarketData(&a, id);
      if (rc) printf("LOCAL %d %d\n", id, rc);
      break;
    }
    case 'Y': {
      int lots = 0;
      if (sscanf(line, "Y %*d %ld %c %c %d", &ref, &dir, &offset, &lots) != 4 ||
          lots != 1 || !strchr("01", dir) || !strchr("0134", offset)) {
        printf("LOCAL %d -1\n", id);
        break;
      }
      auto a = account<CThostFtdcInputOrderField>();
      strcpy(a.InstrumentID, symbol);
      strcpy(a.ExchangeID, exchange);
      strcpy(a.UserID, user.UserID);
      snprintf(a.OrderRef, sizeof a.OrderRef, "%ld", ref);
      a.Direction = dir;
      a.CombOffsetFlag[0] = offset;
      a.CombHedgeFlag[0] = THOST_FTDC_HF_Speculation;
      a.OrderPriceType = THOST_FTDC_OPT_AnyPrice;
      a.TimeCondition = THOST_FTDC_TC_IOC;
      a.VolumeCondition = THOST_FTDC_VC_AV;
      a.ContingentCondition = THOST_FTDC_CC_Immediately;
      a.ForceCloseReason = THOST_FTDC_FCC_NotForceClose;
      a.MinVolume = 1;
      a.VolumeTotalOriginal = lots;
      printf("LOCAL %d %d\n", id, api->ReqOrderInsert(&a, id));
      break;
    }
#endif
    case 'B': {
      int lots = 1;
      if (sscanf(line, "B %*d %ld %c %c %lf %c %d", &ref, &dir, &offset, &price,
                 &kind, &lots) != 6 ||
          lots < 1 || lots > 2 || !strchr("01", dir) ||
          !strchr("0134", offset) || price <= 0)
        _exit(2);
      auto a = account<CThostFtdcInputOrderField>();
      strcpy(a.InstrumentID, symbol);
      strcpy(a.ExchangeID, exchange);
      strcpy(a.UserID, user.UserID);
      snprintf(a.OrderRef, sizeof a.OrderRef, "%ld", ref);
      a.Direction = dir;
      a.CombOffsetFlag[0] = offset;
      a.CombHedgeFlag[0] = THOST_FTDC_HF_Speculation;
      a.OrderPriceType = THOST_FTDC_OPT_LimitPrice;
      a.LimitPrice = price;
      a.MinVolume = 1;
      a.VolumeTotalOriginal = lots;
      a.TimeCondition = kind == 'G' ? THOST_FTDC_TC_GFD : THOST_FTDC_TC_IOC;
      a.VolumeCondition = THOST_FTDC_VC_AV;
      a.ContingentCondition = THOST_FTDC_CC_Immediately;
      a.ForceCloseReason = THOST_FTDC_FCC_NotForceClose;
#ifdef QUANT_WINDOWS
      double start = now_seconds();
      int rc = api->ReqOrderInsert(&a, id);
      printf("TRACE B %ld %.9f %.9f\n", ref, start, now_seconds());
      printf("LOCAL %d %d\n", id, rc);
#else
      sent(api->ReqOrderInsert(&a, id));
#endif
      break;
    }
    default:
      _exit(2);
    }
  }
};
int main() {
  setbuf(stdout, nullptr);
  Trader t;

  char line[256];
  if (!fgets(line, sizeof line, stdin) ||
      sscanf(line, "%12s %40s", t.user.UserID, t.user.Password) != 2)
    return 2;
  memset(line, 0, sizeof line);
  strcpy(t.user.BrokerID, "9999");
  t.api = CThostFtdcTraderApi::CreateFtdcTraderApi("./td/");
  t.api->RegisterSpi(&t);
  char addr[] = "tcp://182.254.243.31:30003";
  t.api->RegisterFront(addr);
  t.api->SubscribePrivateTopic(THOST_TERT_QUICK);
  t.api->SubscribePublicTopic(THOST_TERT_QUICK);
  t.api->Init();
  while (fgets(line, sizeof line, stdin))
    t.command(line);
  _exit(0);
}
