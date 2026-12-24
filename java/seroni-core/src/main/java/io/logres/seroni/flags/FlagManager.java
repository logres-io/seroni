package io.logres.seroni.flags;

import io.logres.seroni.context.Context;
import io.logres.seroni.flags.FlagDefinition.Governance;
import io.logres.seroni.flags.FlagModel.ClientOverride;
import io.logres.seroni.flags.FlagModel.ClientOverrideInput;
import io.logres.seroni.flags.FlagModel.ManagedFlag;
import io.logres.seroni.flags.FlagModel.UpdateFlagInput;
import java.util.List;
import org.jspecify.annotations.Nullable;

/** Optional read/write management contract implemented by memory, database, redis, and platform drivers. */
public interface FlagManager {

  void syncDefinitions(List<FlagDefinition> definitions);

  List<ManagedFlag> listFlags();

  ManagedFlag getFlag(String key);

  ManagedFlag updateFlag(Context context, String key, UpdateFlagInput input);

  ManagedFlag setClientOverride(Context context, String key, String clientId, ClientOverrideInput input);

  /** An operator's removal of one client's override. */
  default ManagedFlag deleteClientOverride(Context context, String key, String clientId) {
    return deleteClientOverride(context, key, clientId, false);
  }

  /** Removes one client's override; {@code asClient} is {@link ClientOverrideInput}'s. */
  ManagedFlag deleteClientOverride(Context context, String key, String clientId, boolean asClient);

  void deleteOrphan(Context context, String key);

  /** The check of a change with {@code asClient}, on the flag as it is at the moment of the write. */
  static void requireClientMayChange(FlagDefinition definition, @Nullable ClientOverride override) {
    if (definition.governance() != Governance.CLIENT_MANAGED) {
      throw FlagException.operatorsOnly("flag '" + definition.key() + "' is operators-only");
    }
    if (override != null && override.locked()) {
      throw FlagException.locked("client override for '" + definition.key() + "' is locked by an operator");
    }
  }
}
