import * as React from "react";

export type AppIconProps = React.SVGProps<SVGSVGElement>;

function BaseIcon({ children, ...props }: AppIconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden={props["aria-label"] ? undefined : true}
      {...props}
    >
      {children}
    </svg>
  );
}

/** 侧边栏折叠/展开：超椭圆窗框 + 上下留白悬浮侧轨（收起态附带微展开箭头）。 */
export function SidebarToggleIcon({
  collapsed = false,
  ...props
}: AppIconProps & { collapsed?: boolean }) {
  return (
    <BaseIcon {...props}>
      <rect
        x="3.25"
        y="4.25"
        width="17.5"
        height="15.5"
        rx="4.2"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      {collapsed ? (
        <path
          d="M8.2 9v6M12.5 9.8L14.7 12l-2.2 2.2"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <path
          d="M8.5 8.2v7.6"
          stroke="currentColor"
          strokeWidth="1.55"
          strokeLinecap="round"
        />
      )}
    </BaseIcon>
  );
}

/** 新建对话：未闭合超椭圆稿纸弧框 + 45° 纤细执笔尖。 */
export function ComposeNewIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M11.8 4.5H8.2A4.2 4.2 0 0 0 4 8.7v7.1A4.2 4.2 0 0 0 8.2 20h7.1a4.2 4.2 0 0 0 4.2-4.2v-3.6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M17.9 3.8a1.65 1.65 0 0 1 2.33 2.33l-6.8 6.82-2.75.57.57-2.75 6.65-6.97Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </BaseIcon>
  );
}

/** 搜索对话：留白微气口光学放大镜。 */
export function OpticalSearchIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <circle
        cx="10.75"
        cy="10.75"
        r="6.25"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M16.3 16.3L19.8 19.8"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 多选删除入口：双轨平行清单 + 首行微勾与次行圆点。 */
export function ChecklistSelectIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M3.8 8.3l1.65 1.65 3.15-3.3"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M11.6 8.3h8.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle
        cx="6.1"
        cy="15.8"
        r="1.95"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <path
        d="M11.6 15.8h8.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 会话多选态行前勾选框：圆润超椭圆微选框，取代粗硬的直角 CheckSquare。 */
export function SelectionBoxIcon({
  checked = false,
  checkColor = "var(--ds-brand-primary-text)",
  ...props
}: AppIconProps & { checked?: boolean; checkColor?: string }) {
  return (
    <BaseIcon {...props}>
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="4.5"
        fill={checked ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.5"
      />
      {checked ? (
        <path
          d="M8.3 12.2l2.4 2.4 5-5.2"
          stroke={checkColor}
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : null}
    </BaseIcon>
  );
}

/** 设置（S1 · 六角螺母芯）：圆角正六边形 + 通透大圆孔。 */
export function SettingsHexNutIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M10.44 4.1Q12 3.2 13.56 4.1L18.06 6.7Q19.62 7.6 19.62 9.4V14.6Q19.62 16.4 18.06 17.3L13.56 19.9Q12 20.8 10.44 19.9L5.94 17.3Q4.38 16.4 4.38 14.6V9.4Q4.38 7.6 5.94 6.7Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <circle
        cx="12"
        cy="12"
        r="2.9"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </BaseIcon>
  );
}

/** 图像生成：单层超椭圆画幅 + 微日环 + 一笔流线弧山。 */
export function ImageCanvasIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <rect
        x="3.5"
        y="3.5"
        width="17"
        height="17"
        rx="4.3"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <circle
        cx="15.3"
        cy="8.7"
        r="1.4"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <path
        d="M4 16.3c3.1-3.2 5.9-3.2 9-.3 1.7 1.6 3.7 1.7 7-.6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 主题配色：光学半影色环，取代卡通画板调色盘。 */
export function ChromaticLensIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <circle
        cx="12"
        cy="12"
        r="8.25"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path d="M12 6.6a5.4 5.4 0 0 1 0 10.8V6.6Z" fill="currentColor" />
      <path
        d="M12 6.6a5.4 5.4 0 0 0 0 10.8"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 明暗切换（浅色态）：微芒八星日。 */
export function SunMicroRayIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <circle
        cx="12"
        cy="12"
        r="3.85"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M12 3.2v1.6M12 19.2v1.6M3.2 12h1.6M19.2 12h1.6M5.78 5.78l1.13 1.13M17.09 17.09l1.13 1.13M18.22 5.78l-1.13 1.13M6.91 17.09l-1.13 1.13"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 明暗切换（深色态）：纤薄弦月。 */
export function MoonCrescentIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M19.2 14.5A7.4 7.4 0 0 1 9.5 4.8a7.45 7.45 0 1 0 9.7 9.7Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </BaseIcon>
  );
}

/** Web 鉴权退出登录：极细超椭圆门廊 + 出向细箭。 */
export function SignOutPortalIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M10.5 4.25H7.8A3.55 3.55 0 0 0 4.25 7.8v8.4a3.55 3.55 0 0 0 3.55 3.55h2.7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        d="M10 12h9.5M16.2 8.6L19.75 12l-3.55 3.4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </BaseIcon>
  );
}

/** 添加菜单 (+)：1.5px 等臂圆端细十字。 */
export function HairlinePlusIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M12 5.25v13.5M5.25 12h13.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 联网搜索关闭态：极简经纬球，与工具栏 1.5px 几何线条一致。 */
export function GlobeMeridianIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <circle
        cx="12"
        cy="12"
        r="8.25"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <ellipse
        cx="12"
        cy="12"
        rx="3.55"
        ry="8.25"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        d="M4.1 12h15.8"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 对话框拓展选项（MCP / 技能 / 插件 / 快捷语）：四象限旋转星枢模块，取代快递纸箱。 */
export function ExtensionBentoIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <rect
        x="3.75"
        y="3.75"
        width="6.5"
        height="6.5"
        rx="1.9"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <rect
        x="3.75"
        y="13.75"
        width="6.5"
        height="6.5"
        rx="1.9"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <rect
        x="13.75"
        y="13.75"
        width="6.5"
        height="6.5"
        rx="1.9"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <rect
        x="17"
        y="2.4"
        width="6.1"
        height="6.1"
        rx="1.6"
        transform="rotate(45 17 2.4)"
        stroke="currentColor"
        strokeWidth="1.5"
      />
    </BaseIcon>
  );
}

/** 工作区右侧文件抽屉开关：圆润文件夹 + 右分栏悬浮侧轨，取代碎裂目录树。 */
export function WorkspaceDrawerFolderIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M3.5 7.6A2.6 2.6 0 0 1 6.1 5h3.1c.64 0 1.24.28 1.65.77l.95 1.13c.41.49 1.01.77 1.65.77h4.45a2.6 2.6 0 0 1 2.6 2.6v6.33a2.6 2.6 0 0 1-2.6 2.6H6.1a2.6 2.6 0 0 1-2.6-2.6V7.6Z"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M15.4 10.6v5.8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 工作区权限三态弧顶建筑盾：询问批准(勾) / 默认权限(净盾) / 完全访问(感叹警示)。 */
export function PermissionShieldIcon({
  preset = "balanced",
  ...props
}: AppIconProps & { preset?: "confirm_each" | "balanced" | "full_access" }) {
  return (
    <BaseIcon {...props}>
      <path
        d="M12 3.2l6.6 2.15A1.8 1.8 0 0 1 19.85 7v4.4c0 4.65-3.15 8.3-7.45 9.45a1.6 1.6 0 0 1-.8 0C7.3 19.7 4.15 16.05 4.15 11.4V7A1.8 1.8 0 0 1 5.4 5.35L12 3.2Z"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      {preset === "confirm_each" ? (
        <path
          d="M9.5 12.1l1.75 1.75 3.45-3.5"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : preset === "full_access" ? (
        <>
          <path
            d="M12 8.3v4.4"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
          />
          <circle cx="12" cy="15.6" r="0.85" fill="currentColor" />
        </>
      ) : null}
    </BaseIcon>
  );
}

/** 实时语音对话：五轨谐波声纹，取代老式电话听筒。 */
export function VoiceWaveformIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M4.5 10.2v3.6M8.25 7v10M12 4.2v15.6M15.75 7v10M19.5 10.2v3.6"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 快捷消息：1.5px 修长几何闪电。 */
export function QuickBoltIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M13.2 3.5L6.4 13.2h5.1l-.7 7.3 6.8-9.7h-5.1l.7-7.3Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </BaseIcon>
  );
}

/** 提示词优化：双曲内凹四芒星 + 微星芒。 */
export function PromptSparkleIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M11.5 3.6C12.05 8.15 13.85 9.95 18.4 10.5C13.85 11.05 12.05 12.85 11.5 17.4C10.95 12.85 9.15 11.05 4.6 10.5C9.15 9.95 10.95 8.15 11.5 3.6Z"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
      <path
        d="M18.6 16.4v3.4M16.9 18.1h3.4"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 语音转写麦克风：悬浮胶囊麦头 + 留白托弧。 */
export function CapsuleMicIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <rect
        x="9.25"
        y="3.5"
        width="5.5"
        height="9.5"
        rx="2.75"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M6.2 11.5a5.8 5.8 0 0 0 11.6 0M12 17.3v3.2"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </BaseIcon>
  );
}

/** 主发送按钮：窄翼穿云上箭头。 */
export function SendArrowUpIcon(props: AppIconProps) {
  return (
    <BaseIcon {...props}>
      <path
        d="M12 18.5V5.7M7.1 10.5L12 5.5l4.9 5"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </BaseIcon>
  );
}

/** 推理强度仪表：252° 留白几何弧盘 + 随挡位平滑偏转的 1.5px 圆端指针。 */
export function ReasoningGaugeIcon({
  angle = 0,
  ...props
}: AppIconProps & { angle?: number }) {
  return (
    <BaseIcon {...props}>
      <path
        d="M5.04 18.65A8.6 8.6 0 1 1 18.96 18.65"
        stroke="currentColor"
        strokeWidth="1.55"
        strokeLinecap="round"
      />
      <g
        className="transition-transform duration-(--ds-duration-expand) ease-[var(--ds-ease-soft)] motion-reduce:transition-none"
        style={{
          transformOrigin: "12px 13.6px",
          transform: `rotate(${angle}deg)`,
        }}
      >
        <path
          d="M12 13.6V7.8"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </g>
      <circle cx="12" cy="13.6" r="1.4" fill="currentColor" />
    </BaseIcon>
  );
}
