# 热连接间隙与同网约束

Lite 重铺热连接时，间隙统一取约束器中当前铜层、当前对象类型与 Copper 对应的同网间距。网络直接绑定优先，其次网类，最后工程默认同网规则。修改规则后需要重新铺铜，已保存的 ACTUAL 不会自行变化。

KiCad 等来源中的铜区 `thermal.gap_mm`、焊盘或过孔 `thermalGapMm` 继续保存在 hqpcbx 来源数据中，但不再覆盖有效重铺间隙。KiCad `connect_pads clearance` 只保存在 `source_kicad` 来源快照中，不写成有效 `clearance_mm`；普通异网铺铜统一读取当前 Constraint/DesignRule。KiCad 工程和网类规则仍可导入 DesignRule 矩阵。热桥宽度和连接模式继续保留；焊盘形状及局部 `thermal_bridge_angle` 不再转换为逐焊盘 `ortho/diag`，重铺统一继承铜区按 through/smd/via 给出的模式。

铺铜与 DRC 共用规则解析器。同网热连接间隙按同网 DesignRule 解析；显式零间距有效，非法或冲突的矩阵格会报错。未配置对应矩阵格时使用兼容缺省 0.2 mm，不能以 KiCad 源间隙或异网规则代替。

统一规则来源不等于所有 DRC 都会通过。旧 ACTUAL 需重新铺铜；其他间距、连通性及热桥几何仍需检查，当前 DRC 的热桥采样判定也存在独立限制。
